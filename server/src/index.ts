// HTTP API for the web UI (routes listed at the bottom of types.ts).
import { DescribeRepositoriesCommand, ECRClient } from '@aws-sdk/client-ecr';
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import cors from 'cors';
import express, { type Request, type Response } from 'express';
import { approvalPlan, awsSteps, readWatchdog, setDashboard, teardown } from './aws/steps.js';
import { GROQ_MODEL, LOCAL_MODEL, PROVIDER, groqConfigured, groqReady, ollamaReady } from './llm/ollama.js';
import { Engine, WORKSPACES } from './pipeline/engine.js';
import path from 'node:path';
import { RunStore } from './pipeline/store.js';
import { docker, imageTag } from './steps/common.js';
import { localSteps } from './steps/index.js';
import type { InstanceSize, RunConfig, RunState } from './types.js';

const INSTANCE_SIZES: InstanceSize[] = ['t4g.micro', 't4g.small', 't4g.medium'];

export function createApp(
  store = new RunStore(),
  engine = new Engine(store, [...localSteps, ...awsSteps], {
    planApproval: approvalPlan,
    cleanup: removeLocalImages,
  }),
) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

  const getRun = (req: Request, res: Response) => {
    const run = store.get(String(req.params.id));
    if (!run) res.status(404).json({ error: 'run not found' });
    return run;
  };

  app.post('/api/runs', (req, res) => {
    const problem = validateConfig(req.body);
    if (problem) return void res.status(400).json({ error: problem });
    const body = req.body as RunConfig;
    const config: RunConfig = { ...body, aws: { ...body.aws, openPorts: body.aws.openPorts ?? [] } };
    const run = store.create(config);
    void engine.start(run);
    res.status(201).json({ id: run.id });
  });

  app.get('/api/runs', (_req, res) => {
    res.json(store.list().map((r) => ({ id: r.id, repoUrl: redactUrl(r.config.repoUrl), status: r.status, createdAt: r.createdAt })));
  });

  app.get('/api/runs/:id', (req, res) => {
    const run = getRun(req, res);
    if (run) res.json(redactRun(run));
  });

  app.get('/api/runs/:id/events', (req, res) => {
    const run = getRun(req, res);
    if (!run) return;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.flushHeaders();
    const unsubscribe = store.subscribe(run.id, (e) => res.write(`data: ${JSON.stringify(e)}\n\n`));
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  app.post('/api/runs/:id/approve', (req, res) => {
    const run = getRun(req, res);
    if (!run) return;
    if (typeof req.body?.approved !== 'boolean') return void res.status(400).json({ error: 'body must be { approved: boolean }' });
    if (!engine.approve(run.id, req.body.approved)) return void res.status(409).json({ error: `run is not awaiting approval (status: ${run.status})` });
    res.json({ ok: true });
  });

  app.post('/api/runs/:id/dashboard', async (req, res) => {
    const run = getRun(req, res);
    if (!run) return;
    if (typeof req.body?.enabled !== 'boolean') return void res.status(400).json({ error: 'body must be { enabled: boolean }' });
    if (run.status !== 'live') return void res.status(409).json({ error: `dashboard needs a live run (status: ${run.status})` });
    try {
      // Behind the host's nginx (deploy/host) the header carries the browser's address, set by nginx itself.
      const forwarded = process.env.TRUST_PROXY === '1' ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '';
      const dashboard = forwarded ? await setDashboard(run, req.body.enabled, forwarded) : await setDashboard(run, req.body.enabled);
      // Mirror into the event stream so other tabs and replays see the new state.
      store.emit(run.id, { type: 'output', node: 'dashboard', data: dashboard });
      store.emit(run.id, {
        type: 'node', node: 'dashboard', status: 'success',
        summary: dashboard?.enabled ? 'Metrics and logs running' : 'Dashboard available (off)',
      });
      store.nodeLog(run.id, 'dashboard', `Dashboard turned ${req.body.enabled ? 'on' : 'off'}`);
      res.json(dashboard);
    } catch (err) {
      res.status(500).json({ error: message(err) });
    }
  });

  app.get('/api/runs/:id/watchdog', async (req, res) => {
    const run = getRun(req, res);
    if (!run) return;
    if (run.status !== 'live') return void res.status(409).json({ error: `watchdog needs a live run (status: ${run.status})` });
    try {
      res.json(await readWatchdog(run));
    } catch (err) {
      res.status(502).json({ error: message(err) });
    }
  });

  app.post('/api/runs/:id/teardown', async (req, res) => {
    const run = getRun(req, res);
    if (!run) return;
    // Wait for the pipeline to stop so a step mid-way through creating a resource has recorded it.
    await engine.cancel(run.id);
    try {
      const deleted = await teardown(run);
      run.status = 'torn-down';
      store.touch(run.id);
      for (const line of deleted) store.nodeLog(run.id, 'dashboard', `teardown: ${line}`);
      res.json({ deleted });
    } catch (err) {
      res.status(500).json({ error: message(err) });
    }
  });

  app.get('/api/health/local', async (_req, res) => {
    const [dockerOk, ollama, groq, awsAccount] = await Promise.all([
      docker.ping().then(() => true, () => false),
      ollamaReady(),
      groqReady(),
      callerAccount(),
    ]);
    const awsPermissions = awsAccount ? await deployPermissions() : undefined;
    res.json({
      docker: dockerOk, ollama, model: LOCAL_MODEL, awsAccount, awsPermissions,
      llm: { default: PROVIDER === 'groq' ? 'groq' : 'local', groq: groqConfigured() ? { ready: groq, model: GROQ_MODEL } : undefined },
    });
  });

  return app;
}

async function callerAccount(): Promise<string | undefined> {
  try {
    const sts = new STSClient({ region: process.env.AWS_REGION ?? 'us-east-1', profile: process.env.AWS_PROFILE });
    const id = await sts.send(new GetCallerIdentityCommand({}), { abortSignal: AbortSignal.timeout(5000) });
    return id.Account;
  } catch {
    return undefined;
  }
}

// Probes two actions from the deploy policy. "Not found" means allowed; AccessDenied means the policy isn't attached.
async function deployPermissions(): Promise<{ ok: boolean; missing: string[] }> {
  const region = process.env.AWS_REGION ?? 'us-east-1';
  const probes: Array<[string, () => Promise<unknown>]> = [
    ['ecr:DescribeRepositories', () => new ECRClient({ region, profile: process.env.AWS_PROFILE })
      .send(new DescribeRepositoriesCommand({ repositoryNames: ['builddoctor/permission-probe'] }), { abortSignal: AbortSignal.timeout(5000) })],
    ['iam:GetRole', () => new IAMClient({ region, profile: process.env.AWS_PROFILE })
      .send(new GetRoleCommand({ RoleName: 'BuildDoctorEC2Role' }), { abortSignal: AbortSignal.timeout(5000) })],
  ];
  const missing: string[] = [];
  await Promise.all(probes.map(async ([action, call]) => {
    try {
      await call();
    } catch (e) {
      const name = (e as { name?: string }).name ?? '';
      if (/AccessDenied|Unauthorized/.test(name)) missing.push(action);
    }
  }));
  return { ok: missing.length === 0, missing };
}

function validateConfig(b: unknown): string | undefined {
  const c = b as Partial<RunConfig> | undefined;
  if (!c || typeof c.repoUrl !== 'string' || !/^(https:\/\/|git@)/.test(c.repoUrl)) return 'repoUrl must be an https:// or git@ URL';
  if (c.llm !== undefined && c.llm !== 'local' && c.llm !== 'groq') return 'llm must be "local" or "groq"';
  if (c.llm === 'groq' && !groqConfigured()) return 'Groq is not configured on the server (set GROQ_API_KEY in .env)';
  if (c.branch !== undefined && (typeof c.branch !== 'string' || !/^[\w./-]+$/.test(c.branch))) return 'invalid branch';
  if (c.appPort !== undefined && !(Number.isInteger(c.appPort) && c.appPort > 0 && c.appPort < 65536)) return 'invalid appPort';
  if (c.env !== undefined && !isStringMap(c.env)) return 'env must be a string map';
  if (c.serviceEnv !== undefined && (!c.serviceEnv || typeof c.serviceEnv !== 'object' || Array.isArray(c.serviceEnv) || Object.values(c.serviceEnv).some((e) => !isStringMap(e)))) {
    return 'serviceEnv must map service names to string maps';
  }
  if (!c.aws || typeof c.aws.region !== 'string' || !/^[a-z]{2}-[a-z]+-\d$/.test(c.aws.region)) return 'aws.region is required';
  if (!INSTANCE_SIZES.includes(c.aws.instanceType)) return `aws.instanceType must be one of ${INSTANCE_SIZES.join(', ')}`;
  if (c.aws.openPorts !== undefined && (!Array.isArray(c.aws.openPorts) || c.aws.openPorts.some((p) => !Number.isInteger(p) || p < 1 || p > 65535))) return 'invalid aws.openPorts';
  if (c.maxFixAttempts !== undefined && !(Number.isInteger(c.maxFixAttempts) && c.maxFixAttempts >= 0 && c.maxFixAttempts <= 10)) return 'maxFixAttempts must be 0-10';
  return undefined;
}

function isStringMap(v: unknown): v is Record<string, string> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string');
}

// Env values never leave the server; the UI only needs the names.
function redactRun<T extends { config: RunConfig }>(run: T): T {
  const mask = (e: Record<string, string>) => Object.fromEntries(Object.keys(e).map((k) => [k, '***']));
  const env = run.config.env && mask(run.config.env);
  const serviceEnv = run.config.serviceEnv && Object.fromEntries(Object.entries(run.config.serviceEnv).map(([s, e]) => [s, mask(e)]));
  return { ...run, config: { ...run.config, env, ...(serviceEnv ? { serviceEnv } : {}), repoUrl: redactUrl(run.config.repoUrl) } };
}

// Credentials embedded in an https clone URL.
function redactUrl(url: string): string {
  return url.replace(/(https?:\/\/)[^@\s/]+@/, '$1***@');
}

async function removeLocalImages(run: RunState): Promise<void> {
  const perService = Object.values(run.services ?? {}).map((s) => s.image).filter((t): t is string => !!t);
  const pushed = Object.values(run.outputs.services ?? {}).map((s) => s.imageUri).filter((t): t is string => !!t);
  const tags = [...new Set([imageTag(run.id), ...perService, ...(run.outputs.ecrRepoUri ? [`${run.outputs.ecrRepoUri}:${run.id}`] : []), ...pushed])];
  for (const t of tags) await docker.getImage(t).remove({ force: true }).catch(() => {});
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

if (!process.env.VITEST) {
  const port = Number(process.env.PORT ?? 4000);
  const store = new RunStore(path.join(WORKSPACES, 'runs'));
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { store.flush(); process.exit(0); });
  createApp(store).listen(port, () => console.log(`BuildDoctor server on :${port}`));
}
