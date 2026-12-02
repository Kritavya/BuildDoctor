#!/bin/bash
# BuildDoctor host watchdog. Run every 30s by builddoctor-watchdog.timer (as root).
#
# systemd already restarts a service whose process exits. This covers the case systemd cannot see:
# the process is alive but no longer answers. Each check is an HTTP request with a timeout;
# after MAX_MISSES misses in a row the service is restarted. It also frees Docker build cache
# when the disk fills up, since every run builds images on this machine.
#
# State (read by the UI at /host/watchdog.json): /var/lib/builddoctor-watchdog/state.json
set -u

STATE_DIR=${STATE_DIR:-/var/lib/builddoctor-watchdog}
STATE=$STATE_DIR/state.json
MAX_MISSES=${MAX_MISSES:-3}
DISK_LIMIT=${DISK_LIMIT:-85}
API_URL=${API_URL:-http://127.0.0.1:4000/api/runs}
NGINX_URL=${NGINX_URL:-http://127.0.0.1/healthz}

mkdir -p "$STATE_DIR"
[ -s "$STATE" ] && jq -e . "$STATE" >/dev/null 2>&1 || echo '{"checks":{}}' > "$STATE"
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)

get() { jq -r --arg n "$1" --arg k "$2" '.checks[$n][$k] // 0' "$STATE"; }

# record <name> <ok:0|1> <unit to restart>
record() {
  local name=$1 ok=$2 unit=$3
  local misses restarts last
  misses=$(get "$name" consecutiveFailures)
  restarts=$(get "$name" restarts)
  last=$(jq -r --arg n "$name" '.checks[$n].lastRestartAt // empty' "$STATE")
  if [ "$ok" = 1 ]; then
    misses=0
  else
    misses=$((misses + 1))
    echo "watchdog: $name did not answer ($misses/$MAX_MISSES)"
    if [ "$misses" -ge "$MAX_MISSES" ]; then
      echo "watchdog: restarting $unit"
      systemctl restart "$unit" && { restarts=$((restarts + 1)); last=$now; misses=0; }
    fi
  fi
  local status=healthy
  [ "$ok" = 1 ] || status=unhealthy
  local tmp
  tmp=$(mktemp "$STATE_DIR/.state.XXXXXX")
  jq --arg n "$name" --arg s "$status" --arg t "$now" --arg l "$last" --arg u "$unit" \
     --argjson m "$misses" --argjson r "$restarts" \
     '.checks[$n] = {status:$s, unit:$u, consecutiveFailures:$m, restarts:$r, lastCheckAt:$t}
      | if $l != "" then .checks[$n].lastRestartAt = $l else . end
      | .updatedAt = $t' "$STATE" > "$tmp" && chmod 644 "$tmp" && mv "$tmp" "$STATE"
}

probe() { curl -fsS -m 5 -o /dev/null "$1" 2>/dev/null && echo 1 || echo 0; }

record api "$(probe "$API_URL")" builddoctor.service
record nginx "$(probe "$NGINX_URL")" nginx.service
record docker "$(docker info >/dev/null 2>&1 && echo 1 || echo 0)" docker.service

# Disk: drop build cache and untagged images only, never an image a run may still push.
used=$(df --output=pcent / | tail -1 | tr -dc 0-9)
if [ "${used:-0}" -ge "$DISK_LIMIT" ]; then
  echo "watchdog: disk at ${used}%, pruning Docker build cache"
  docker builder prune -f >/dev/null 2>&1
  docker image prune -f >/dev/null 2>&1
  used=$(df --output=pcent / | tail -1 | tr -dc 0-9)
fi
tmp=$(mktemp "$STATE_DIR/.state.XXXXXX")
jq --argjson d "${used:-0}" --argjson lim "$DISK_LIMIT" '.disk = {usedPercent:$d, pruneAtPercent:$lim}' "$STATE" > "$tmp" \
  && chmod 644 "$tmp" && mv "$tmp" "$STATE"
exit 0
