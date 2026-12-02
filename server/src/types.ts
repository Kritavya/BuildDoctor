// Shared contract between the pipeline engine, the steps, the HTTP API and the web UI.
// The web app imports this file directly (see web/src/api.ts) — keep it free of Node imports.

export type NodeId =
  | 'clone'
  | 'analyze'
  | 'dockerfile'
  | 'lint'
  | 'build'
  | 'smoke'
  | 'approve'
  | 'ecr'
  | 'securityGroup'
  | 'ec2'
  | 'deploy'
  | 'proxy'
  | 'health'
  | 'watchdog'
  | 'dashboard';

export const PIPELINE: NodeId[] = [
  'clone', 'analyze', 'dockerfile', 'lint', 'build', 'smoke',
  'approve', 'ecr', 'securityGroup', 'ec2', 'deploy', 'proxy', 'health', 'watchdog', 'dashboard',
];

// Edges the doctor loop can send execution back along (drawn as dashed retry edges in the UI).
export const RETRY_EDGES: Array<[from: NodeId, to: NodeId]> = [
  ['lint', 'dockerfile'],
  ['build', 'dockerfile'],
  ['smoke', 'dockerfile'],
  ['health', 'deploy'],
];

export type NodeStatus = 'idle' | 'running' | 'success' | 'failed' | 'waiting' | 'skipped';

// Graviton (arm64): images built natively on Apple Silicon run as-is, no cross-compile.
export type InstanceSize = 't4g.micro' | 't4g.small' | 't4g.medium';

export interface RunConfig {
  repoUrl: string;
  branch?: string;              // default: repo default branch
  appPort?: number;             // override detected port
  env?: Record<string, string>; // passed to container; values never logged or sent to the LLM
  // Multi-service runs: per-service env on top of `env` (service value wins). Keyed by ServicePlan.name;
  // same secrecy rules as `env`.
  serviceEnv?: Record<string, Record<string, string>>;
  aws: {
    region: string;             // e.g. ap-south-1
    instanceType: InstanceSize;
    openPorts: number[];        // inbound ports opened to 0.0.0.0/0 (app port is always added)
    existingInstanceId?: string;
    existingSecurityGroupId?: string;
  };
  maxFixAttempts?: number;      // doctor loop retries, default 3
  llm?: 'local' | 'groq';       // model that plans and writes Dockerfiles; default from the server's LLM_PROVIDER
}

// Runtime-config change the doctor loop may apply before a retry. Whitelisted: only the container
// port can be remapped. Env values are never patched; a missing env var fails with "please provide X".
export interface ConfigPatch {
  appPort?: number;
  service?: string;             // multi-service runs: the service whose port appPort remaps (absent: the primary)
}

// The top-level fields describe the primary service (services[0]) so single-service consumers keep working.
export interface AnalysisResult {
  runtime: 'node' | 'python' | 'go' | 'unknown';
  framework?: string;           // express, next, fastapi, django, flask...
  entryCommand?: string;        // npm start, uvicorn main:app ...
  port?: number;
  envVars: string[];            // names only
  dependencyFiles: string[];
  dockerfile: 'missing' | 'present';
  services?: ServicePlan[];     // every deployable service; [0] is the primary. Absent on old runs.
}

// One deployable unit from the service plan. All paths are relative to the repo root.
export interface ServicePlan {
  name: string;                 // unique slug; names the image and the per-service state
  root: string;                 // package directory ('.' for single-package repos)
  context: string;              // docker build context (the repo root for workspace members, so shared packages resolve)
  dockerfile: string;           // Dockerfile path, relative to the repo root
  existingDockerfile: boolean;  // the repo shipped this Dockerfile (kept + reviewed, rewritten only on failure)
  kind: 'server' | 'static';    // static: buildCommand output (outputDir) served by a static file server
  runtime: string;              // node, python, go, ...
  framework?: string;
  runtimeImage?: string;        // base image the model chose, e.g. node:20-slim
  installCommand?: string;      // runs in `context`
  buildCommand?: string;        // runs in `root`
  startCommand?: string;        // runs in `root`; servers only
  outputDir?: string;           // static only, relative to `root`
  port: number;                 // container port the service listens on
  portEvidence: string;         // where the port came from (file:line or how the command pins it)
  envVars: string[];            // env var names this service reads (names only)
  dependsOn: string[];          // other services it calls (their URLs must be injected via env at deploy)
}

// Per-service progress through dockerfile/lint/build/smoke. `hash` is the Dockerfile hash the stage ran on,
// so a doctor-loop retry re-runs only the service whose Dockerfile changed.
export interface ServiceStage {
  status: 'success' | 'failed';
  summary?: string;
  hash?: string;
}

export interface ServiceRun {
  dockerfile?: string;          // current Dockerfile content
  dockerfileMode?: 'generated' | 'existing' | 'fixed';
  image?: string;               // local image tag (the primary service uses imageTag(runId))
  lint?: ServiceStage;
  build?: ServiceStage;
  smoke?: ServiceStage;
}

// Root-cause report format from the concept doc (§11).
export interface Diagnosis {
  rootCause: string;
  evidence: string;
  attemptedFix: string;
  result: 'fixed' | 'not-fixed';
  nextStep?: string;
}

export interface ApprovalRequest {
  actions: string[]; // human readable: "Create EC2 instance t3.micro in ap-south-1"
  services?: ApprovalService[]; // multi-service runs: what each container gets, for the UI
}

export interface ApprovalService {
  name: string;
  container: string;            // container name on the instance (app-<service>)
  image: string;                // ECR tag, e.g. builddoctor/shop:<runId>-api
  port: number;
  kind: 'server' | 'static';
  injected: Record<string, string>; // env set to another service's address (not secret), e.g. API_URL=http://app-api:4000
  unset: string[];              // env names the service reads that nobody provided ("you may need to set X")
  notes: string[];              // dependency addresses BuildDoctor could not wire up by itself
}

// One deployed service (multi-service runs). url/healthy are filled in by the health check.
export interface ServiceOutput {
  port: number;
  container: string;
  imageUri?: string;
  url?: string;
  healthy?: boolean;
}

export interface DeployOutputs {
  ecrRepoUri?: string;
  imageUri?: string;
  securityGroupId?: string;
  instanceId?: string;
  publicIp?: string;
  appUrl?: string;
  services?: Record<string, ServiceOutput>; // multi-service runs only, keyed by ServicePlan.name
  dashboard?: { enabled: boolean; metricsUrl?: string; logsUrl?: string };
  proxyUrl?: string;            // http://<public-ip>/ through the bd-nginx reverse proxy
  // What the proxy/watchdog steps put on the instance, so teardown of a pre-existing instance can remove it.
  // network: a Docker network the proxy step created (single-service runs; multi-service runs reuse deploy's).
  hostAddons?: { proxy?: boolean; watchdog?: boolean; network?: string };
  // sg-rule id: <groupId>:<port>:<cidr>, an ingress rule we added to a pre-existing security group.
  created: Array<{ type: 'ecr' | 'sg' | 'sg-rule' | 'ec2' | 'iam-role' | 'instance-profile'; id: string }>; // for teardown
}

// Watchdog state file on the instance (/var/lib/builddoctor/watchdog.json), keyed by container name.
export interface WatchdogContainer {
  status: 'healthy' | 'unhealthy';
  consecutiveFailures: number;
  restarts: number;
  lastRestartAt: string | null; // ISO 8601, UTC
  lastCheckAt: string;
  url?: string;                 // what the watchdog probes on the instance
}

export interface WatchdogState {
  intervalSec: number;
  failureThreshold: number;     // consecutive misses before docker restart
  updatedAt: string;
  containers: Record<string, WatchdogContainer>;
}

// Server -> UI over SSE at GET /api/runs/:id/events
export type RunEvent =
  | { type: 'node'; node: NodeId; status: NodeStatus; summary?: string; attempt?: number }
  | { type: 'log'; node: NodeId; line: string; ts: number }
  | { type: 'output'; node: NodeId; data: unknown }          // shown in the node's side panel
  // Multi-service runs: one service's state within a node (dockerfile, lint, build, smoke, deploy, health).
  | { type: 'service'; node: NodeId; service: string; status: NodeStatus; summary?: string }
  | { type: 'retry'; from: NodeId; to: NodeId; attempt: number; diagnosis: Diagnosis; patch?: ConfigPatch; service?: string }
  | { type: 'approval'; request: ApprovalRequest }           // pipeline pauses at 'approve'
  // Local model output. History keeps start/end only (end has the full text, capped ~12KB);
  // deltas are batched (~70ms) and sent to live subscribers only. Prompts are never sent.
  | {
      type: 'llm'; id: string; node: NodeId; service?: string; label: string; phase: 'start' | 'delta' | 'end';
      text?: string; ok?: boolean; ms?: number; tokens?: number; // delta: new text, tokens/ms so far; end: totals
      thinking?: string; // delta only: reasoning text from reasoning models, shown live, never part of the answer
      model?: string;    // start only: "groq · openai/gpt-oss-120b" or "local · qwen2.5-coder:7b"
    }
  | { type: 'done'; status: 'live' | 'failed'; appUrl?: string; services?: Record<string, ServiceOutput>; diagnosis?: Diagnosis };

export interface RunState {
  id: string;
  config: RunConfig;
  nodes: Record<NodeId, {
    status: NodeStatus; summary?: string; attempt?: number; output?: unknown; logs: string[];
    services?: Record<string, { status: NodeStatus; summary?: string }>; // from 'service' events
  }>;
  analysis?: AnalysisResult;
  dockerfile?: string;          // the primary service's Dockerfile
  services?: Record<string, ServiceRun>; // keyed by ServicePlan.name
  outputs: DeployOutputs;
  status: 'running' | 'awaiting-approval' | 'live' | 'failed' | 'torn-down';
  createdAt: number;
}

// HTTP API (server on :4000, web proxies /api):
//   POST /api/runs                      body RunConfig        -> { id }
//   GET  /api/runs/:id                                         -> RunState
//   GET  /api/runs/:id/events           SSE of RunEvent (replays history first)
//   POST /api/runs/:id/approve          body { approved: boolean }
//   POST /api/runs/:id/dashboard        body { enabled: boolean } -> DeployOutputs['dashboard']
//   GET  /api/runs/:id/watchdog                                -> WatchdogState (409 unless the run is live)
//   POST /api/runs/:id/teardown                                -> { deleted: string[] }
//   GET  /api/health/local                                     -> { docker, ollama, model, awsAccount?, awsPermissions?: { ok, missing[] } }
