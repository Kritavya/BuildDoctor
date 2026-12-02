// Watchdog on the instance: `--restart unless-stopped` covers crashes, not hangs. A systemd service runs a
// bash loop that probes every container over HTTP and `docker restart`s one after 3 consecutive misses.
import type { Step } from '../pipeline/step.js';
import type { RunState, WatchdogState } from '../types.js';
import { runShell } from './ssm.js';
import { deployServices } from './services.js';
import { NGINX_CONTAINER } from './proxy.js';
import { PROXY_PORT, errMsg } from './util.js';

export const WATCHDOG_SCRIPT = '/opt/builddoctor/watchdog.sh';
export const WATCHDOG_STATE = '/var/lib/builddoctor/watchdog.json';
export const WATCHDOG_UNIT = 'builddoctor-watchdog.service';
export const WATCHDOG_INTERVAL_SEC = 30;
export const WATCHDOG_THRESHOLD = 3;

export interface WatchTarget {
  container: string;
  url: string; // probed from the instance itself
}

const CONTAINER_SAFE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const URL_SAFE = /^http:\/\/127\.0\.0\.1:\d{1,5}\/[A-Za-z0-9._/-]*$/;

// The bash loop. Alive = any HTTP answer (4xx/5xx included); only a refused connection or a 5s timeout
// is a miss, so a hung process is restarted but an app that answers errors is left alone.
// Targets are validated and single-quoted, nothing from user env reaches the script.
export function watchdogScript(opts: { targets: WatchTarget[]; intervalSec?: number; threshold?: number }): string {
  const interval = opts.intervalSec ?? WATCHDOG_INTERVAL_SEC;
  const threshold = opts.threshold ?? WATCHDOG_THRESHOLD;
  if (!opts.targets.length) throw new Error('Watchdog needs at least one container');
  for (const t of opts.targets) {
    if (!CONTAINER_SAFE.test(t.container)) throw new Error(`Container name not usable by the watchdog: ${t.container}`);
    if (!URL_SAFE.test(t.url)) throw new Error(`Watchdog URL must be a local http URL: ${t.url}`);
  }
  if (new Set(opts.targets.map((t) => t.container)).size !== opts.targets.length) throw new Error('Duplicate watchdog container');
  return [
    '#!/bin/bash',
    '# BuildDoctor watchdog: restarts a container that stops answering HTTP. Generated; rewritten on every deploy.',
    'set -u',
    `INTERVAL=${interval}`,
    `THRESHOLD=${threshold}`,
    `STATE=${WATCHDOG_STATE}`,
    'TARGETS=(',
    ...opts.targets.map((t) => `  '${t.container} ${t.url}'`),
    ')',
    'declare -A FAILS RESTARTS LAST_RESTART LAST_CHECK STATUS',
    'mkdir -p "$(dirname "$STATE")"',
    'now() { date -u +%Y-%m-%dT%H:%M:%SZ; }',
    "alive() { local code; code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' \"$1\" 2>/dev/null); [ -n \"$code\" ] && [ \"$code\" != 000 ]; }",
    'write_state() {',
    '  local first=1 t name url lr',
    '  {',
    '    printf \'{"intervalSec":%d,"failureThreshold":%d,"updatedAt":"%s","containers":{\' "$INTERVAL" "$THRESHOLD" "$(now)"',
    '    for t in "${TARGETS[@]}"; do',
    '      name=${t%% *}; url=${t#* }',
    '      lr=null; [ -n "${LAST_RESTART[$name]:-}" ] && lr="\\"${LAST_RESTART[$name]}\\""',
    "      [ $first -eq 1 ] || printf ','",
    '      first=0',
    '      printf \'"%s":{"status":"%s","consecutiveFailures":%d,"restarts":%d,"lastRestartAt":%s,"lastCheckAt":"%s","url":"%s"}\' \\',
    '        "$name" "${STATUS[$name]}" "${FAILS[$name]}" "${RESTARTS[$name]}" "$lr" "${LAST_CHECK[$name]}" "$url"',
    '    done',
    "    printf '}}\\n'",
    '  } > "$STATE.tmp" && mv -f "$STATE.tmp" "$STATE"',
    '}',
    'for t in "${TARGETS[@]}"; do',
    '  name=${t%% *}; FAILS[$name]=0; RESTARTS[$name]=0; STATUS[$name]=healthy; LAST_CHECK[$name]=""',
    'done',
    'echo "Watching ${#TARGETS[@]} container(s) every ${INTERVAL}s, restart after ${THRESHOLD} misses"',
    'while true; do',
    '  for t in "${TARGETS[@]}"; do',
    '    name=${t%% *}; url=${t#* }',
    '    LAST_CHECK[$name]=$(now)',
    '    if alive "$url"; then',
    '      [ "${STATUS[$name]}" = unhealthy ] && echo "$name: answering again"',
    '      FAILS[$name]=0; STATUS[$name]=healthy',
    '    else',
    '      FAILS[$name]=$(( ${FAILS[$name]} + 1 )); STATUS[$name]=unhealthy',
    '      echo "$name: no answer from $url (${FAILS[$name]}/$THRESHOLD)"',
    '      if [ "${FAILS[$name]}" -ge "$THRESHOLD" ]; then',
    '        if docker restart "$name" >/dev/null 2>&1; then',
    '          RESTARTS[$name]=$(( ${RESTARTS[$name]} + 1 )); LAST_RESTART[$name]=$(now)',
    '          echo "$name: restarted (restart #${RESTARTS[$name]})"',
    '        else',
    '          echo "$name: docker restart failed"',
    '        fi',
    '        FAILS[$name]=0',
    '      fi',
    '    fi',
    '  done',
    '  write_state',
    '  sleep "$INTERVAL"',
    'done',
  ].join('\n') + '\n';
}

export const WATCHDOG_UNIT_FILE = [
  '[Unit]',
  'Description=BuildDoctor container watchdog',
  'After=docker.service',
  'Wants=docker.service',
  '',
  '[Service]',
  'Type=simple',
  `ExecStart=/bin/bash ${WATCHDOG_SCRIPT}`,
  'Restart=always',
  'RestartSec=5',
  '',
  '[Install]',
  'WantedBy=multi-user.target',
].join('\n') + '\n';

// Writes script + unit (quoted heredocs: nothing expands), (re)starts the service and prints the first state.
export function watchdogInstallScript(script: string): string {
  for (const body of [script, WATCHDOG_UNIT_FILE]) {
    if (body.split('\n').some((l) => l === 'BD_WATCHDOG_EOF')) throw new Error('watchdog file contains the heredoc delimiter');
  }
  return [
    'set -euo pipefail',
    `mkdir -p /opt/builddoctor "$(dirname ${WATCHDOG_STATE})"`,
    `cat > ${WATCHDOG_SCRIPT} <<'BD_WATCHDOG_EOF'`,
    script.replace(/\n$/, ''),
    'BD_WATCHDOG_EOF',
    `chmod 700 ${WATCHDOG_SCRIPT}`,
    `cat > /etc/systemd/system/${WATCHDOG_UNIT} <<'BD_WATCHDOG_EOF'`,
    WATCHDOG_UNIT_FILE.replace(/\n$/, ''),
    'BD_WATCHDOG_EOF',
    `rm -f ${WATCHDOG_STATE}`,
    'systemctl daemon-reload',
    `systemctl enable ${WATCHDOG_UNIT} >/dev/null 2>&1`,
    `systemctl restart ${WATCHDOG_UNIT}`,
    `for i in $(seq 1 60); do [ -s ${WATCHDOG_STATE} ] && break; sleep 1; done`,
    `systemctl is-active ${WATCHDOG_UNIT}`,
    `cat ${WATCHDOG_STATE}`,
  ].join('\n');
}

export const WATCHDOG_REMOVE_SCRIPT = [
  `systemctl disable --now ${WATCHDOG_UNIT} >/dev/null 2>&1 || true`,
  `rm -f /etc/systemd/system/${WATCHDOG_UNIT} ${WATCHDOG_SCRIPT} ${WATCHDOG_STATE} ${WATCHDOG_STATE}.tmp`,
  'systemctl daemon-reload >/dev/null 2>&1 || true',
].join('\n');

// What the watchdog watches for this run: every app container on its host port, plus bd-nginx when it runs.
export function watchTargets(run: RunState): WatchTarget[] {
  const targets = deployServices(run).map((s) => ({ container: s.container, url: `http://127.0.0.1:${s.port}/` }));
  if (run.outputs.proxyUrl) targets.push({ container: NGINX_CONTAINER, url: `http://127.0.0.1:${PROXY_PORT}/nginx-health` });
  return targets;
}

export function parseWatchdogState(stdout: string): WatchdogState | undefined {
  const line = stdout.split('\n').reverse().find((l) => l.trim().startsWith('{'));
  if (!line) return undefined;
  try {
    const s = JSON.parse(line) as WatchdogState;
    return s && typeof s.containers === 'object' ? s : undefined;
  } catch {
    return undefined;
  }
}

// Reads the state file from the instance (GET /api/runs/:id/watchdog).
export async function readWatchdog(run: RunState): Promise<WatchdogState> {
  const { instanceId } = run.outputs;
  if (!instanceId) throw new Error('No instance for this run');
  const res = await runShell(run.config.aws.region, instanceId, `cat ${WATCHDOG_STATE}`, { comment: `BuildDoctor watchdog state ${run.id}`, timeoutMs: 60_000 });
  const state = res.status === 'Success' ? parseWatchdogState(res.stdout) : undefined;
  if (!state) throw new Error(`Watchdog state not available on ${instanceId}: ${(res.stderr || res.stdout).trim().slice(-300) || res.status}`);
  return state;
}

export const watchdogStep: Step = {
  id: 'watchdog',
  async run(ctx) {
    const { run } = ctx;
    const { instanceId } = run.outputs;
    if (!instanceId) return { ok: false, summary: 'No instance', error: 'Missing instanceId from earlier steps' };
    try {
      const targets = watchTargets(run);
      ctx.log(`Installing ${WATCHDOG_UNIT}: probe every ${WATCHDOG_INTERVAL_SEC}s, docker restart after ${WATCHDOG_THRESHOLD} misses in a row`);
      for (const t of targets) ctx.log(`  ${t.container}: ${t.url}`);
      run.outputs.hostAddons = { ...run.outputs.hostAddons, watchdog: true };
      const res = await runShell(run.config.aws.region, instanceId, watchdogInstallScript(watchdogScript({ targets })), {
        comment: `BuildDoctor watchdog ${run.id}`, signal: ctx.signal, timeoutMs: 3 * 60_000,
      });
      const state = res.status === 'Success' ? parseWatchdogState(res.stdout) : undefined;
      if (!state) {
        const tail = (res.stderr || res.stdout).trim().split('\n').slice(-20).join('\n');
        return { ok: false, summary: `Watchdog install ${res.status === 'Success' ? 'wrote no state' : res.status}`, error: `exit ${res.exitCode}: ${tail}` };
      }
      for (const [name, c] of Object.entries(state.containers)) ctx.log(`  ${name}: ${c.status}`);
      const n = targets.length;
      return { ok: true, summary: `Watching ${n} container${n === 1 ? '' : 's'} every ${WATCHDOG_INTERVAL_SEC}s`, output: state };
    } catch (e) {
      return { ok: false, summary: 'Watchdog install failed', error: errMsg(e) };
    }
  },
};
