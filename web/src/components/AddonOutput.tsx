import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { WatchdogState } from '../contract'
import type { ProxyOutput } from '../outputs'

function clock(iso: string | null | undefined) {
  if (!iso) return undefined
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/** Output of the proxy step: the URL people open and where each path goes. */
export function ProxyFacts({ out }: { out: ProxyOutput }) {
  const rows: Array<[string, React.ReactNode]> = [
    ['URL', <a key="u" href={out.proxyUrl} target="_blank" rel="noreferrer">{out.proxyUrl}</a>],
    ['Routes', out.routes.map((r) => <code key={r}>{r}</code>)],
    ['App via nginx', out.app],
    ['Image', <code key="i">{out.image}</code>],
    ['Network', <code key="n">{out.network}</code>],
  ]
  return (
    <dl className="facts">
      {rows.map(([k, v]) => (
        <div key={k} className="facts-row">
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Watchdog state per container, with a refresh that re-reads the state file on the instance. */
export function WatchdogPanel({ initial, live, load }: {
  initial: WatchdogState
  live: boolean
  load?: () => Promise<WatchdogState>
}) {
  // A refresh result is kept only while it belongs to the current step output.
  const [fresh, setFresh] = useState<{ from: WatchdogState; state: WatchdogState }>()
  const state = fresh?.from === initial ? fresh.state : initial
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const refresh = async () => {
    if (!load) return
    setBusy(true)
    setError(undefined)
    try {
      setFresh({ from: initial, state: await load() })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const entries = Object.entries(state.containers)
  const unhealthy = entries.filter(([, c]) => c.status !== 'healthy').length
  return (
    <div className="svc-out">
      <div className="wd-head">
        <p className={`svc-state is-${unhealthy ? 'failed' : 'success'}`}>
          <span className="svc-dot" />
          <strong>{unhealthy ? `${unhealthy} not answering` : 'All healthy'}</strong>
          <span className="svc-state-sum">· {entries.length} container{entries.length === 1 ? '' : 's'}</span>
        </p>
        <button type="button" className="copy-btn" onClick={() => void refresh()} disabled={!live || !load || busy}
          title={live ? 'Read the state again from the instance' : 'Available while the run is live'}>
          <RefreshCw size={13} className={busy ? 'spin' : undefined} />
          <span>{busy ? 'Refreshing' : 'Refresh'}</span>
        </button>
      </div>
      <dl className="facts">
        {entries.map(([name, c]) => (
          <div key={name} className="facts-row">
            <dt>
              <span className={`svc-state is-${c.status === 'healthy' ? 'success' : 'failed'}`}>
                <span className="svc-dot" />
                <strong>{name}</strong>
              </span>
            </dt>
            <dd className="wd-facts">
              <span>
                {c.status === 'healthy' ? 'Healthy' : `Not answering (${c.consecutiveFailures} of ${state.failureThreshold} misses)`}
                {' · '}{c.restarts === 1 ? '1 restart' : `${c.restarts} restarts`}
              </span>
              <span className="wd-sub">
                {c.lastRestartAt ? `Last restart ${clock(c.lastRestartAt)}` : 'Never restarted'}
                {c.lastCheckAt && ` · checked ${clock(c.lastCheckAt)}`}
              </span>
            </dd>
          </div>
        ))}
      </dl>
      {error ? <p className="svc-note wd-error">Could not read the watchdog state: {error}</p>
        : <p className="svc-note">Checked every {state.intervalSec}s; restarted after {state.failureThreshold} misses in a row. Any HTTP answer counts as alive. State updated {clock(state.updatedAt)}.</p>}
    </div>
  )
}
