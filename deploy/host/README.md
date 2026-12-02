# Hosting BuildDoctor on AWS

BuildDoctor normally runs on your laptop. This folder puts the same app on one EC2 instance so it has a URL:

```
browser ── :80 ──> nginx ──┬── /            built web UI (web/dist)
        (password)         ├── /api/        Node server on 127.0.0.1:4000 (systemd: builddoctor.service)
                           ├── /healthz     answered by nginx, no password
                           └── /host/watchdog.json   live watchdog state
```

The hosted version uses Groq for the model (no Ollama on the instance) and the instance role for AWS access, so no access keys are stored on the machine.

## What is here

| File | Purpose |
|---|---|
| `nginx.conf` | Reverse proxy: serves the UI, proxies `/api` with buffering off (run events are a live stream), password on everything except `/healthz`, rate limit on the API. |
| `builddoctor.service` | Runs the server as the `builddoctor` user. `Restart=always` handles crashes. |
| `watchdog.sh`, `builddoctor-watchdog.service`, `builddoctor-watchdog.timer` | Every 30 seconds: request the API, nginx and Docker with a timeout. Three misses in a row restarts that service. Also clears Docker build cache when the disk passes 85%. |
| `setup.sh` | Install or update. Run it again after every push. |

## Why a watchdog when systemd already restarts things

systemd restarts a process that exits. It cannot tell when a process is still running but has stopped answering (stuck event loop, exhausted connections). The watchdog checks from the outside, the way a user would, and only that kind of check catches a hang.

Try it: `sudo systemctl kill -s STOP builddoctor` freezes the server without killing it. systemd still reports it as active. Within about 90 seconds the watchdog restarts it, and `restarts` goes up by one in `/host/watchdog.json`.

## Setting up a new host

1. Launch an Amazon Linux 2023 arm64 instance (t4g.medium, 30 GB) with a security group that allows inbound tcp/80 only. Do not tag it `Project=BuildDoctor`: that tag marks instances BuildDoctor itself is allowed to terminate.
2. Give it an instance role with `AmazonSSMManagedInstanceCore`, `docs/iam/deploy-user-policy.json`, and `ssm:GetParameter` on `/builddoctor-host/*`.
3. Create the two SecureString parameters `/builddoctor-host/GROQ_API_KEY` and `/builddoctor-host/BASIC_AUTH_PASSWORD`.
4. Install `docker git nginx jq` with dnf and Node 24, then run `sudo bash deploy/host/setup.sh` (through SSM Session Manager; SSH is never opened).

The metrics and logs dashboard of a run is opened only to the address of the browser that turned it on. If your network leaves through several public addresses, list its ranges in `/etc/builddoctor/env.local` as `DASHBOARD_ALLOW_CIDRS=a.b.c.d/nn,...` and restart the service.

To turn the password off for a demo, `sudo touch /etc/builddoctor/no-auth` and run `setup.sh` again; delete the file and run it again to turn it back on. With the password off, anyone who has the URL can start runs on your AWS account.

The site is plain HTTP. Put it behind a domain with a certificate before using it for anything beyond a demo.
