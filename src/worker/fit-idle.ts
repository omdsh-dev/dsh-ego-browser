/**
 * The "abandoned fit" safety net (spaces panel, issue #117).
 *
 * A "fit to sidebar" override is the panel's view of a page, but it also changes
 * the viewport the agent's own scripts automate against. A panel that vanished
 * without sending `clear` (closed tab, crashed shell) must not leave the agent
 * browser stuck at sidebar width, so after no consumer activity for the idle
 * window every fit is cleared. The spaces payload is the source of truth: a
 * panel that returns finds no `fit` and re-applies if it still wants one.
 *
 * What counts as consumer activity is deliberately narrow. The host probes
 * `/api/health` before reusing the worker (worker-client's launchedWorkerPort)
 * and that probe runs on every `ego_*` tool call, and `/api/viewport/repair` is
 * poked after every agent script — neither means a panel is attached. Counting
 * "any request except repair" as activity meant the idle clear could never fire
 * while the agent worked, so a vanished panel's fit lived forever. Only paths a
 * panel itself drives refresh the clock; while a panel is connected its SSE
 * stream (`/api/stream`) keeps the clock fresh anyway.
 */

export const DEFAULT_FIT_IDLE_CLEAR_MS = 5 * 60_000

/**
 * EGO_CAST_FIT_IDLE_MS is an undocumented test hook — a real-browser check
 * cannot wait five minutes.
 */
export function fitIdleClearMs(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.EGO_CAST_FIT_IDLE_MS)
  return configured > 0 ? configured : DEFAULT_FIT_IDLE_CLEAR_MS
}

/** GET paths only a panel drives: its SSE connect and its spaces poll. */
const PANEL_GET_PATHS = new Set(['/api/stream', '/api/spaces'])

/** POST paths only a panel drives: fit apply/clear and the watch lease it holds. */
const PANEL_POST_PATHS = new Set(['/api/viewport', '/api/watch/start', '/api/watch/switch', '/api/watch/stop'])

/** Does this loopback request prove a panel is attached? Everything else (health probes, repairs, …) is host traffic. */
export function isPanelConsumerRequest(method: string | undefined, pathname: string): boolean {
  if (method === 'GET') return PANEL_GET_PATHS.has(pathname)
  if (method === 'POST') return PANEL_POST_PATHS.has(pathname)
  return false
}

/** What the guard needs from the fit registry, read at tick time (the browser connection can be replaced). */
export interface FitIdleView {
  fittedCount(): number
  clearAll(): Promise<unknown>
}

/**
 * Tracks consumer activity and clears every fit once the idle window passed
 * without any. `refresh` is called from panel-owned request paths and while an
 * SSE stream is connected; `tick` runs on the worker's 1 s metadata timer.
 * A `clearAll` that is already running is never overlapped (the worker-side
 * `fitClearInFlight` flag used to do this inline).
 */
export class FitIdleGuard {
  private lastConsumerAt: number
  private clearInFlight = false

  constructor(
    private readonly idleMs: number,
    private readonly view: FitIdleView,
    private readonly now: () => number = Date.now,
  ) {
    this.lastConsumerAt = now()
  }

  refresh(): void {
    this.lastConsumerAt = this.now()
  }

  async tick(): Promise<void> {
    if (this.clearInFlight) return
    if (this.now() - this.lastConsumerAt <= this.idleMs) return
    if (this.view.fittedCount() === 0) return
    this.clearInFlight = true
    try {
      await this.view.clearAll()
    } catch {
      /* a failed clear is retried on the next tick */
    } finally {
      this.clearInFlight = false
    }
  }
}
