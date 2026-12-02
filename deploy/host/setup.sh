#!/bin/bash
# Installs or updates BuildDoctor on an Amazon Linux 2023 host. Safe to run again: it pulls the
# latest code, rebuilds the UI and restarts the services.
#
# Needs (see deploy/host/README.md): docker, git, nginx, jq and Node 24 installed; an instance role
# that carries docs/iam/deploy-user-policy.json; and two SSM SecureString parameters:
#   /builddoctor-host/GROQ_API_KEY         model provider key
#   /builddoctor-host/BASIC_AUTH_PASSWORD  password for the web UI (user: BASIC_USER, default "builddoctor")
set -euo pipefail

REPO_URL=${REPO_URL:-https://github.com/Kritavya/BuildDoctor.git}
BRANCH=${BRANCH:-main}
BASIC_USER=${BASIC_USER:-builddoctor}
APP=/opt/builddoctor/app
REGION=${AWS_REGION:-$(curl -fsS -m 3 -H "X-aws-ec2-metadata-token: $(curl -fsS -m 3 -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' http://169.254.169.254/latest/api/token)" http://169.254.169.254/latest/meta-data/placement/region)}

param() { aws ssm get-parameter --region "$REGION" --with-decryption --name "$1" --query Parameter.Value --output text; }

id builddoctor >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/builddoctor --shell /sbin/nologin builddoctor
usermod -aG docker builddoctor
mkdir -p /opt/builddoctor /etc/builddoctor /var/lib/builddoctor/workspaces /var/lib/builddoctor-watchdog
chown -R builddoctor:builddoctor /opt/builddoctor /var/lib/builddoctor

if [ -d "$APP/.git" ]; then
  sudo -u builddoctor git -C "$APP" fetch --quiet origin "$BRANCH"
  sudo -u builddoctor git -C "$APP" reset --quiet --hard "origin/$BRANCH"
else
  sudo -u builddoctor git clone --quiet --branch "$BRANCH" "$REPO_URL" "$APP"
fi
cd "$APP"
sudo -u builddoctor env HOME=/var/lib/builddoctor npm ci --no-audit --no-fund
sudo -u builddoctor env HOME=/var/lib/builddoctor npm run build -w web

# Server settings. No AWS_PROFILE: the SDK picks up the instance role.
umask 077
cat > /etc/builddoctor/env <<ENV
PORT=4000
AWS_REGION=$REGION
LLM_PROVIDER=groq
GROQ_API_KEY=$(param /builddoctor-host/GROQ_API_KEY)
GROQ_MODEL=${GROQ_MODEL:-openai/gpt-oss-120b}
WORKSPACES_DIR=/var/lib/builddoctor/workspaces
TRUST_PROXY=1
HOME=/var/lib/builddoctor
ENV
printf '%s:%s\n' "$BASIC_USER" "$(param /builddoctor-host/BASIC_AUTH_PASSWORD | openssl passwd -apr1 -stdin)" > /etc/nginx/builddoctor.htpasswd
chown root:nginx /etc/nginx/builddoctor.htpasswd
chmod 640 /etc/nginx/builddoctor.htpasswd
umask 022
# Open demo mode: `touch /etc/builddoctor/no-auth` and run this script again. Anyone with the URL can then
# start runs on this AWS account, so remove the file (and run this again) when the demo is over.
if [ -e /etc/builddoctor/no-auth ]; then
  rm -f /etc/nginx/builddoctor-auth.conf
  echo "WARNING: password is OFF (/etc/builddoctor/no-auth exists)"
else
  printf 'auth_basic "BuildDoctor";\nauth_basic_user_file /etc/nginx/builddoctor.htpasswd;\n' > /etc/nginx/builddoctor-auth.conf
fi

install -m 644 deploy/host/nginx.conf /etc/nginx/nginx.conf
install -m 644 deploy/host/builddoctor.service deploy/host/builddoctor-watchdog.service deploy/host/builddoctor-watchdog.timer /etc/systemd/system/
chmod 755 deploy/host/watchdog.sh
nginx -t
systemctl daemon-reload
systemctl enable --quiet docker nginx builddoctor.service builddoctor-watchdog.timer
systemctl restart builddoctor.service
systemctl restart nginx
systemctl restart builddoctor-watchdog.timer

for i in $(seq 1 30); do
  curl -fsS -m 3 -o /dev/null http://127.0.0.1:4000/api/runs 2>/dev/null && break
  sleep 2
done
curl -fsS -m 3 -o /dev/null http://127.0.0.1:4000/api/runs || { journalctl -u builddoctor -n 40 --no-pager; echo "API did not start"; exit 1; }
curl -fsS -m 3 http://127.0.0.1/healthz
echo "BuildDoctor is up: commit $(sudo -u builddoctor git -C "$APP" rev-parse --short HEAD)"
