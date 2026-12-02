import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DescribeSecurityGroupsCommand, EC2Client } from '@aws-sdk/client-ec2';
import { ECRClient } from '@aws-sdk/client-ecr';
import { GetCommandInvocationCommand, SendCommandCommand, SSMClient } from '@aws-sdk/client-ssm';

vi.mock('../../src/llm/ollama.js', () => ({ chatJson: vi.fn() }));
import { awsSteps, plannedActions, teardown } from '../../src/aws/steps.js';
import { NGINX_IMAGE, nginxConfig, proxyRemoveScript, proxyScript } from '../../src/aws/proxy.js';
import { WATCHDOG_REMOVE_SCRIPT, parseWatchdogState, watchdogInstallScript, watchdogScript, watchTargets } from '../../src/aws/watchdog.js';
import type { ServicePlan } from '../../src/types.js';
import { fastTiming, makeCtx, makeRun } from './helpers.js';

const ec2 = mockClient(EC2Client);
const ecr = mockClient(ECRClient);
const ssm = mockClient(SSMClient);
const step = (id: string) => awsSteps.find((s) => s.id === id)!;

const bashOk = (script: string) => execFileSync('bash', ['-n'], { input: script, stdio: ['pipe', 'pipe', 'pipe'] });

function plan(name: string, port: number, kind: ServicePlan['kind'] = 'server', dependsOn: string[] = []): ServicePlan {
  return { name, root: name, context: '.', dockerfile: `${name}/Dockerfile`, existingDockerfile: false, kind, runtime: 'node', port, portEvidence: 'x', envVars: [], dependsOn };
}

function deployed(services?: ServicePlan[]) {
  const run = makeRun();
  if (services) run.analysis = { runtime: 'node', envVars: [], dependencyFiles: [], dockerfile: 'missing', port: services[0].port, services };
  Object.assign(run.outputs, { instanceId: 'i-1', publicIp: '1.2.3.4', securityGroupId: 'sg-1', imageUri: 'x/y:run123' });
  return run;
}

function commandReturns(stdout: string, status = 'Success') {
  ssm.on(SendCommandCommand).resolves({ Command: { CommandId: 'cmd-1' } });
  ssm.on(GetCommandInvocationCommand).resolves({ Status: status as 'Success', ResponseCode: status === 'Success' ? 0 : 1, StandardOutputContent: stdout, StandardErrorContent: '' });
}
const sentScript = () => ssm.commandCalls(SendCommandCommand)[0].args[0].input.Parameters!.commands[0];
const OPEN_80 = { SecurityGroups: [{ GroupId: 'sg-1', IpPermissions: [{ IpProtocol: 'tcp', FromPort: 80, ToPort: 80, IpRanges: [{ CidrIp: '0.0.0.0/0' }] }] }] };

beforeEach(() => {
  ec2.reset(); ecr.reset(); ssm.reset();
  fastTiming();
});
afterEach(() => vi.unstubAllGlobals());

describe('nginxConfig', () => {
  it('single service: / proxies to app with forwarding + websocket headers and a local health location', () => {
    const conf = nginxConfig({ targets: [{ name: 'app', container: 'app', port: 3000 }], front: 'app' });
    expect(conf).toContain('listen 80 default_server;');
    expect(conf).toContain('resolver 127.0.0.11');
    expect(conf).toMatch(/location \/ \{\n\s+set \$bd_up_front app:3000;\n\s+proxy_pass http:\/\/\$bd_up_front;/);
    for (const h of ['Host $host', 'X-Real-IP $remote_addr', 'X-Forwarded-For $proxy_add_x_forwarded_for', 'X-Forwarded-Proto $scheme', 'Upgrade $http_upgrade', 'Connection $bd_connection_upgrade']) {
      expect(conf).toContain(`proxy_set_header ${h};`);
    }
    expect(conf).toMatch(/location = \/nginx-health \{[^}]*return 200/);
    expect(conf).not.toContain('location /app/'); // single service: no prefix routes
  });

  it('multi service: / goes to the front service and every service gets a prefix-stripped path', () => {
    const conf = nginxConfig({
      targets: [{ name: 'api', container: 'app-api', port: 4000 }, { name: 'web', container: 'app-web', port: 3000 }],
      front: 'web',
    });
    expect(conf).toMatch(/location \/api\/ \{\n\s+set \$bd_up_0 app-api:4000;\n\s+rewrite \^\/api\/\(\.\*\)\$ \/\$1 break;\n\s+proxy_pass http:\/\/\$bd_up_0;/);
    expect(conf).toContain('location = /api { return 301 /api/$is_args$args; }');
    expect(conf).toContain('location /web/ {');
    expect(conf).toContain('set $bd_up_front app-web:3000;');
    // the catch-all comes last
    expect(conf.lastIndexOf('location / {')).toBeGreaterThan(conf.lastIndexOf('location /api/'));
  });

  it('odd names: escapes dots, skips unsafe or reserved names as paths, rejects unsafe containers', () => {
    const conf = nginxConfig({
      targets: [
        { name: 'my.svc', container: 'app-my.svc', port: 5000 },
        { name: 'Bad Name', container: 'app-bad', port: 5001 },
        { name: 'nginx-health', container: 'app-nginx-health', port: 5002 },
        { name: '../etc', container: 'app-etc', port: 5003 },
      ],
      front: 'Bad Name',
    });
    expect(conf).toContain('rewrite ^/my\\.svc/(.*)$ /$1 break;');
    expect(conf).not.toContain('location /Bad Name/');
    expect(conf).not.toContain('location /nginx-health/');
    expect(conf).not.toContain('../etc');
    expect(conf).toContain('set $bd_up_front app-bad:5001;'); // still reachable at / when it is the front
    expect(() => nginxConfig({ targets: [{ name: 'x', container: 'app;rm -rf /', port: 1 }], front: 'x' })).toThrow(/not usable/);
    expect(() => nginxConfig({ targets: [{ name: 'x', container: 'app', port: 1 }], front: 'y' })).toThrow(/Front service/);
  });
});

describe('proxyScript', () => {
  it('writes the config with a quoted heredoc, joins containers to the network and pins nginx', () => {
    const config = nginxConfig({ targets: [{ name: 'app', container: 'app', port: 3000 }], front: 'app' });
    const s = proxyScript({ network: 'builddoctor-run123', containers: ['app'], config });
    expect(s).toContain("<<'BD_NGINX_CONF'");
    expect(s).toContain('$bd_up_front'); // not expanded by the shell
    expect(s).toContain("docker network connect 'builddoctor-run123' 'app'");
    expect(s).toContain(`docker run -d --name bd-nginx --network 'builddoctor-run123' --restart unless-stopped -p 80:80`);
    expect(s).toContain(`--entrypoint nginx -v /opt/builddoctor/nginx/default.conf.new:/etc/nginx/conf.d/default.conf:ro ${NGINX_IMAGE} -t -q`);
    expect(NGINX_IMAGE).toMatch(/^nginx:\d+\.\d+\.\d+-alpine$/);
    bashOk(s);
    bashOk(proxyRemoveScript({ network: 'builddoctor-run123', containers: ['app'] }));
  });
});

describe('watchdogScript', () => {
  const targets = [
    { container: 'app-web', url: 'http://127.0.0.1:3000/' },
    { container: 'bd-nginx', url: 'http://127.0.0.1:80/nginx-health' },
  ];

  it('generates a valid bash loop with the targets, interval and threshold', () => {
    const s = watchdogScript({ targets });
    expect(s).toContain("'app-web http://127.0.0.1:3000/'");
    expect(s).toContain("'bd-nginx http://127.0.0.1:80/nginx-health'");
    expect(s).toContain('INTERVAL=30');
    expect(s).toContain('THRESHOLD=3');
    expect(s).toContain('docker restart "$name"');
    expect(s).toContain('STATE=/var/lib/builddoctor/watchdog.json');
    bashOk(s);
    const install = watchdogInstallScript(s);
    expect(install).toContain("cat > /opt/builddoctor/watchdog.sh <<'BD_WATCHDOG_EOF'");
    expect(install).toContain('systemctl restart builddoctor-watchdog.service');
    expect(install).toContain('Restart=always');
    bashOk(install);
    bashOk(WATCHDOG_REMOVE_SCRIPT);
  });

  it('rejects names and URLs that could break out of the script', () => {
    expect(() => watchdogScript({ targets: [{ container: "app' ; rm -rf / ; '", url: 'http://127.0.0.1:3000/' }] })).toThrow(/not usable/);
    expect(() => watchdogScript({ targets: [{ container: 'app', url: 'http://evil.example/' }] })).toThrow(/local http URL/);
    expect(() => watchdogScript({ targets: [] })).toThrow(/at least one/);
  });

  it('watches every service plus bd-nginx when the proxy runs', () => {
    const run = deployed([plan('web', 3000, 'static'), plan('api', 4000)]);
    expect(watchTargets(run).map((t) => t.container)).toEqual(['app-web', 'app-api']);
    run.outputs.proxyUrl = 'http://1.2.3.4/';
    expect(watchTargets(run)).toEqual([
      { container: 'app-web', url: 'http://127.0.0.1:3000/' },
      { container: 'app-api', url: 'http://127.0.0.1:4000/' },
      { container: 'bd-nginx', url: 'http://127.0.0.1:80/nginx-health' },
    ]);
  });

  it('parses the state line out of command output', () => {
    expect(parseWatchdogState('active\n{"intervalSec":30,"failureThreshold":3,"updatedAt":"t","containers":{}}\n')).toMatchObject({ intervalSec: 30 });
    expect(parseWatchdogState('active\n')).toBeUndefined();
    expect(parseWatchdogState('{broken')).toBeUndefined();
  });
});

describe('proxy step', () => {
  it('starts nginx, checks /nginx-health then /, and records proxyUrl (single service, own network)', async () => {
    ec2.on(DescribeSecurityGroupsCommand).resolves(OPEN_80);
    commandReturns('nginx config OK\nbd-nginx container: Up 2 seconds');
    const fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const run = deployed();
    const res = await step('proxy').run(makeCtx(run));
    expect(res).toMatchObject({ ok: true, summary: 'nginx :80 -> app :3000' });
    expect(run.outputs.proxyUrl).toBe('http://1.2.3.4/');
    expect(run.outputs.hostAddons).toEqual({ proxy: true, network: 'builddoctor-run123' });
    expect(fetch.mock.calls.map((c) => c[0])).toEqual(['http://1.2.3.4/nginx-health', 'http://1.2.3.4/']);
    expect(sentScript()).toContain("docker network connect 'builddoctor-run123' 'app'");
  });

  it('multi service: routes / to the static front end and does not claim the deploy network', async () => {
    ec2.on(DescribeSecurityGroupsCommand).resolves(OPEN_80);
    commandReturns('ok');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok', { status: 200 })));
    const run = deployed([plan('web', 3000, 'static', ['api']), plan('api', 4000)]);
    const res = await step('proxy').run(makeCtx(run));
    expect(res).toMatchObject({ ok: true, output: { front: 'web', routes: ['/ -> app-web:3000', '/web/ -> app-web:3000', '/api/ -> app-api:4000'] } });
    expect(run.outputs.hostAddons).toEqual({ proxy: true });
  });

  it('succeeds when nginx is up but the app is not answering yet, leaving that to the health step', async () => {
    ec2.on(DescribeSecurityGroupsCommand).resolves(OPEN_80);
    commandReturns('ok');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response('x', { status: url.endsWith('nginx-health') ? 200 : 502 })));
    const res = await step('proxy').run(makeCtx(deployed()));
    expect(res).toMatchObject({ ok: true, summary: 'nginx on :80; app not answering yet' });
  });

  it('fails when nginx does not answer from outside', async () => {
    ec2.on(DescribeSecurityGroupsCommand).resolves(OPEN_80);
    commandReturns('ok');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })));
    const run = deployed();
    const res = await step('proxy').run(makeCtx(run));
    expect(res).toMatchObject({ ok: false, summary: 'nginx not reachable from outside' });
    expect(run.outputs.proxyUrl).toBeUndefined();
  });

  it('reports a busy port 80 on the instance', async () => {
    ec2.on(DescribeSecurityGroupsCommand).resolves(OPEN_80);
    commandReturns('Port 80 is already in use on the instance:', 'Failed');
    const res = await step('proxy').run(makeCtx(deployed()));
    expect(res).toMatchObject({ ok: false, summary: 'Port 80 is busy on the instance' });
  });

  it('skips when the app itself is published on port 80', async () => {
    const run = deployed();
    run.config.appPort = 80;
    const res = await step('proxy').run(makeCtx(run));
    expect(res).toMatchObject({ ok: true, summary: "Skipped: app already uses :80" });
    expect(ssm).not.toHaveReceivedCommand(SendCommandCommand);
  });
});

describe('watchdog step', () => {
  it('installs the service and reports what it watches', async () => {
    const state = { intervalSec: 30, failureThreshold: 3, updatedAt: 't', containers: {
      app: { status: 'healthy', consecutiveFailures: 0, restarts: 0, lastRestartAt: null, lastCheckAt: 't' },
      'bd-nginx': { status: 'healthy', consecutiveFailures: 0, restarts: 0, lastRestartAt: null, lastCheckAt: 't' },
    } };
    commandReturns(`active\n${JSON.stringify(state)}\n`);
    const run = deployed();
    run.outputs.proxyUrl = 'http://1.2.3.4/';
    const res = await step('watchdog').run(makeCtx(run));
    expect(res).toMatchObject({ ok: true, summary: 'Watching 2 containers every 30s', output: state });
    expect(run.outputs.hostAddons).toEqual({ watchdog: true });
    expect(sentScript()).toContain("'bd-nginx http://127.0.0.1:80/nginx-health'");
  });

  it('fails when no state file appears', async () => {
    commandReturns('failed', 'Failed');
    const res = await step('watchdog').run(makeCtx(deployed()));
    expect(res.ok).toBe(false);
  });
});

describe('teardown of proxy + watchdog', () => {
  it('removes them from a pre-existing instance, including the network the proxy created', async () => {
    commandReturns('removed');
    const run = deployed();
    run.config.aws.existingInstanceId = 'i-1';
    run.config.aws.existingSecurityGroupId = 'sg-1';
    run.outputs.hostAddons = { proxy: true, watchdog: true, network: 'builddoctor-run123' };
    run.outputs.proxyUrl = 'http://1.2.3.4/';
    const out = await teardown(run);
    const script = sentScript();
    expect(script).toContain('systemctl disable --now builddoctor-watchdog.service');
    expect(script).toContain('docker rm -f bd-nginx');
    expect(script).toContain("docker network disconnect 'builddoctor-run123' 'app'");
    expect(script).toContain("docker network rm 'builddoctor-run123'");
    expect(out).toContain("Removed nginx proxy 'bd-nginx', watchdog service, network builddoctor-run123 from your instance i-1");
    expect(run.outputs.hostAddons).toBeUndefined();
  });

  it('leaves an instance BuildDoctor created alone (it is terminated)', async () => {
    const run = deployed();
    run.outputs.created = [{ type: 'ec2', id: 'i-1' }];
    run.outputs.hostAddons = { proxy: true, watchdog: true };
    ec2.on(DescribeSecurityGroupsCommand).resolves(OPEN_80);
    await teardown(run).catch(() => {});
    expect(ssm).not.toHaveReceivedCommand(SendCommandCommand);
  });
});

describe('approval plan', () => {
  it('lists port 80, the proxy and the watchdog', () => {
    const run = makeRun({}, { existingSecurityGroupId: 'sg-1' });
    const actions = plannedActions(run.config, 3000);
    expect(actions.join('\n')).toContain('add inbound tcp/3000, tcp/80 from 0.0.0.0/0');
    expect(actions.join('\n')).toMatch(/nginx reverse proxy 'bd-nginx' on port 80/);
    expect(actions.join('\n')).toMatch(/watchdog/);
    expect(plannedActions(makeRun().config, 3000).join('\n')).toContain('Create security group with inbound tcp/3000, tcp/80');
  });
});
