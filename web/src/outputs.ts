// Type guards for node outputs (kept out of component files for fast refresh).
import type { AnalysisResult, Diagnosis, WatchdogState } from './contract'

export const isAnalysis = (d: unknown): d is AnalysisResult =>
  typeof d === 'object' && d !== null && 'runtime' in d && 'dockerfile' in d
export const isDiagnosis = (d: unknown): d is Diagnosis =>
  typeof d === 'object' && d !== null && 'rootCause' in d && 'evidence' in d
export const looksLikeDockerfile = (d: unknown): d is string => typeof d === 'string' && /^\s*(#.*\n\s*)*FROM\s/im.test(d)

export const isWatchdogState = (d: unknown): d is WatchdogState =>
  typeof d === 'object' && d !== null && 'containers' in d && 'intervalSec' in d
export interface ProxyOutput { proxyUrl: string; image: string; network: string; front: string; routes: string[]; app: string }
export const isProxyOutput = (d: unknown): d is ProxyOutput =>
  typeof d === 'object' && d !== null && 'proxyUrl' in d && Array.isArray((d as { routes?: unknown }).routes)
