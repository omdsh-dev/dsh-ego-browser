/**
 * Panel "fit to sidebar": per-target viewport emulation owned by the cast worker.
 *
 * Why emulation and not `Browser.setWindowBounds`: Chrome will not shrink a
 * window below roughly 500 px, so a sidebar-narrow viewport can never be reached
 * by resizing the window. `Emulation.setDeviceMetricsOverride` has no such floor
 * and, unlike the window, leaves the user's real browser alone.
 *
 * Lifetime is the whole design. A device-metrics override is scoped to the CDP
 * session that set it and ends the moment that session detaches. The worker is a
 * long-lived process, so it keeps ONE dedicated flat session per fitted target
 * and parks the override on it; `clear` (or the worker/browser going away)
 * detaches the session and the page returns to its normal viewport on its own.
 * Nothing here ever needs a "restore the old size" step.
 *
 * The registry only talks to CDP through the two-method surface below, so the
 * state machine is unit-testable without a browser.
 */
import { clampDeviceScaleFactor, clampEmulatedViewport } from './window-size.ts'

/** The slice of CdpClient this module needs (structural, so tests can fake it). */
export interface ViewportFitCdp {
  call(method: string, params?: unknown, sessionId?: string, timeoutMs?: number): Promise<unknown>
  on(method: string, handler: (params: unknown, sessionId?: string) => void): () => void
}

/** What the spaces payload and the route responses report for a fitted page. */
export interface ViewportFit {
  width: number
  height: number
  deviceScaleFactor: number
}

interface FitEntry extends ViewportFit {
  sessionId: string
  appliedAt: number
  /** When a repair last failed to bring the page back to this fit: something else may own its metrics, so hold off for a while. */
  repairFailedAt?: number
  /** When the pictures of the page first stopped having this fit's size; cleared as soon as one matches again. */
  driftSince?: number
  /** When holding those pictures back and re-sending the fit did not bring them back: show them again and leave the page alone for a while. */
  driftFailedAt?: number
}

/** The CDP session parked on a fitted page and the device scale factor it emulates. */
export interface FitHolder {
  sessionId: string
  deviceScaleFactor: number
}

/** What a page reports about its own viewport: the CSS size and the device pixel ratio. */
export interface PageViewport {
  width: number
  height: number
  deviceScaleFactor: number
}

/** The size of one picture of a page in CSS px: what a screencast frame reports as `deviceWidth` x `deviceHeight`. */
export interface PictureSize {
  width: number
  height: number
}

/** `hold`: the frame is stale and is dropped (see {@link ViewportFitRegistry.checkPicture}). */
export type PictureVerdict = 'show' | 'hold'

/** Evaluated in the page to read a {@link PageViewport}; see {@link parsePageViewport}. */
export const PAGE_VIEWPORT_EXPRESSION = '[innerWidth, innerHeight, devicePixelRatio]'

/** Turn the value of {@link PAGE_VIEWPORT_EXPRESSION} into a PageViewport, or null when it is not one. */
export function parsePageViewport(value: unknown): PageViewport | null {
  if (!Array.isArray(value) || value.length !== 3) return null
  const [width, height, deviceScaleFactor] = value as unknown[]
  for (const n of [width, height, deviceScaleFactor]) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null
  }
  return { width: width as number, height: height as number, deviceScaleFactor: deviceScaleFactor as number }
}

/** Does the page look the way the fit says? (innerWidth/innerHeight are whole numbers; the ratio can carry float noise.) */
function matchesFit(seen: PageViewport, fit: ViewportFit): boolean {
  return Math.abs(seen.width - fit.width) < 1
    && Math.abs(seen.height - fit.height) < 1
    && Math.abs(seen.deviceScaleFactor - fit.deviceScaleFactor) < 0.01
}

/** Slack for a fractional browser scale: at 1.25 a 430 px page reports 430.4. A stale picture is hundreds of px off. */
const PICTURE_TOLERANCE_PX = 4

function pictureMatches(size: PictureSize, fit: ViewportFit): boolean {
  return Math.abs(size.width - fit.width) < PICTURE_TOLERANCE_PX && Math.abs(size.height - fit.height) < PICTURE_TOLERANCE_PX
}

/** Raised when the target id does not name an attachable page. The route maps it to 404. */
export class TargetNotFoundError extends Error {
  readonly targetId: string

  constructor(targetId: string) {
    super(`target not found: ${targetId}`)
    this.name = 'TargetNotFoundError'
    this.targetId = targetId
  }
}

/** A session or target that already went away: the override went with it. */
const GONE_RE = /session with given id|no target with given id|target (?:closed|not found)/i

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** An entry younger than this is never pruned: the target list that proposes it may predate it. */
const PRUNE_GRACE_MS = 5_000

/** The renderer applies a viewport change a few tens of ms after CDP answers; wait that long before checking a repair. */
const REPAIR_VERIFY_DELAY_MS = 120

/** After a repair that did not take, leave that page alone for this long before trying again. */
const REPAIR_BACKOFF_MS = 30_000

/** Frames already in flight when a fit changes still have the old size. */
const PICTURE_GRACE_MS = 800

/** How long stale frames are held back while the fit is re-sent. */
const PICTURE_HOLD_MAX_MS = 1500

export class ViewportFitRegistry {
  readonly #cdp: ViewportFitCdp
  readonly #now: () => number
  readonly #entries = new Map<string, FitEntry>()
  /** Tail of the per-target operation chain; the panel can fire resizes faster than CDP answers. */
  readonly #queues = new Map<string, Promise<void>>()
  readonly #unsubscribe: Array<() => void>
  readonly #onRepaired: ((targetId: string) => void) | undefined

  /** `onRepaired` is told when {@link checkPicture} re-sent a page's fit, so the caller can ask for a fresh picture. */
  constructor(cdp: ViewportFitCdp, now: () => number = Date.now, onRepaired?: (targetId: string) => void) {
    this.#cdp = cdp
    this.#now = now
    this.#onRepaired = onRepaired
    this.#unsubscribe = [
      // The session ended without us asking (tab closed, browser dropped it):
      // its override is already gone, so forget the entry rather than report a fit that no longer exists.
      cdp.on('Target.detachedFromTarget', (params) => {
        const { sessionId } = (params ?? {}) as { sessionId?: unknown }
        if (typeof sessionId !== 'string') return
        for (const [targetId, entry] of this.#entries) {
          if (entry.sessionId === sessionId) this.#entries.delete(targetId)
        }
      }),
      cdp.on('Target.targetDestroyed', (params) => {
        const { targetId } = (params ?? {}) as { targetId?: unknown }
        if (typeof targetId === 'string') this.#entries.delete(targetId)
      }),
    ]
  }

  /** The active fit of a target, or null. The returned object is a copy. */
  get(targetId: string): ViewportFit | null {
    const entry = this.#entries.get(targetId)
    return entry === undefined ? null : { width: entry.width, height: entry.height, deviceScaleFactor: entry.deviceScaleFactor }
  }

  /** Target ids that currently carry an override. */
  fittedTargetIds(): string[] {
    return [...this.#entries.keys()]
  }

  /** Emulate `width` x `height` CSS px at `deviceScaleFactor` on a page. Idempotent; re-applying resizes in place. */
  apply(targetId: string, width: number, height: number, deviceScaleFactor?: unknown): Promise<ViewportFit> {
    return this.#serial(targetId, () => this.#apply(targetId, width, height, deviceScaleFactor))
  }

  /** Remove the override. Resolves to whether this registry actually held one. */
  clear(targetId: string): Promise<boolean> {
    return this.#serial(targetId, () => this.#clear(targetId))
  }

  /**
   * Run `task` on the target's operation queue, so it never overlaps an apply, a clear or another
   * exclusive task for the same page. It is told which session holds the page's override and the
   * device scale factor that session emulates (undefined when the page is not fitted).
   *
   * Clipped `Page.captureScreenshot` calls belong here (a thumbnail has to be scaled down, so it has
   * to clip). While one runs, Chromium rewrites the page's device emulation and, when it finishes,
   * writes back what it saw when it started. Sent on any session but the holder, that write-back
   * drops the device scale factor, and overlapping an apply or a clear it can lose the new override
   * or resurrect the cleared one (the page then stays at the fitted size). Sent on the holder
   * session, one at a time, it leaves the override alone, but the picture then comes out in device
   * pixels (CSS size x clip scale x scale factor): divide the clip scale by `holder.deviceScaleFactor`
   * to get a CSS-sized picture.
   *
   * It cannot help against a clipped screenshot from another process (the agent's ego_screenshot):
   * two of those overlapping, on any two sessions, leave the page stuck at a temporary size. Frames
   * for the panel therefore take unclipped screenshots, which touch nothing.
   *
   * The task must not call apply, clear or exclusive for the same target: it would wait on itself.
   */
  exclusive<T>(targetId: string, task: (holder: FitHolder | undefined) => Promise<T>): Promise<T> {
    return this.#serial(targetId, () => {
      const entry = this.#entries.get(targetId)
      return task(entry === undefined ? undefined : { sessionId: entry.sessionId, deviceScaleFactor: entry.deviceScaleFactor })
    })
  }

  /**
   * Put fitted pages back to their fit when something else disturbed them; resolves to the pages it
   * repaired.
   *
   * An override is only as stable as the other CDP sessions on its page. A clipped screenshot from
   * any other session (the agent's own `ego_screenshot`) rewrites the page's device emulation and,
   * when it ends, writes back what it saw when it started, which does not include our override:
   * the fit loses its device scale factor, or goes altogether, while this registry still reports it.
   * `measure` reads what the page really has right now (null = unknown, leave it alone).
   *
   * Chromium ignores a set whose params equal what the session already holds, so the repair sets a
   * size one pixel off first and the real one right after. If the page still does not match once the
   * renderer has had time to apply it, something else may be rewriting the page's metrics (a script
   * redefining innerWidth, a browser zoom): that page is then left alone for a while instead of being
   * nudged after every call.
   */
  async repair(measure: (targetId: string) => Promise<PageViewport | null>): Promise<string[]> {
    const repaired: string[] = []
    await Promise.allSettled(this.fittedTargetIds().map((targetId) => this.#serial(targetId, async () => {
      const entry = this.#entries.get(targetId)
      if (entry === undefined) return
      if (entry.repairFailedAt !== undefined && this.#now() - entry.repairFailedAt < REPAIR_BACKOFF_MS) return
      const seen = await measure(targetId).catch(() => null)
      if (seen === null || matchesFit(seen, entry)) return
      try {
        await this.#forceSet(entry)
      } catch (error) {
        if (!GONE_RE.test(errorMessage(error))) throw error
        // Parked session gone, and its override with it: there is no fit left to repair.
        this.#entries.delete(targetId)
        return
      }
      repaired.push(targetId)
      await new Promise<void>((resolve) => setTimeout(resolve, REPAIR_VERIFY_DELAY_MS))
      const after = await measure(targetId).catch(() => null)
      if (after !== null && !matchesFit(after, entry)) entry.repairFailedAt = this.#now()
    })))
    return repaired
  }

  /**
   * Judge a screencast frame of a fitted page. A tab that was hidden and shown again can come back with
   * frames of the window's size while the page still reports the fit, so `repair`, which asks the page,
   * misses it. A frame of another size gets the fit re-sent and is held back (the panel keeps the last
   * good one) for up to {@link PICTURE_HOLD_MAX_MS}; after that frames show again and the page is left
   * alone for {@link REPAIR_BACKOFF_MS}, so a failing repair never blanks the panel.
   */
  checkPicture(targetId: string, size: PictureSize): PictureVerdict {
    const entry = this.#entries.get(targetId)
    if (entry === undefined) return 'show'
    if (pictureMatches(size, entry)) {
      entry.driftSince = undefined
      entry.driftFailedAt = undefined
      return 'show'
    }
    const now = this.#now()
    if (now - entry.appliedAt < PICTURE_GRACE_MS) return 'show'
    if (entry.driftFailedAt !== undefined && now - entry.driftFailedAt < REPAIR_BACKOFF_MS) return 'show'
    if (entry.driftSince === undefined) {
      entry.driftSince = now
      this.#refit(targetId)
      return 'hold'
    }
    if (now - entry.driftSince > PICTURE_HOLD_MAX_MS) {
      entry.driftSince = undefined
      entry.driftFailedAt = now
      return 'show'
    }
    return 'hold'
  }

  /** Clear every override (best effort). Used when nobody is watching any more. */
  async clearAll(): Promise<number> {
    const ids = this.fittedTargetIds()
    const results = await Promise.allSettled(ids.map((id) => this.clear(id)))
    return results.filter((result) => result.status === 'fulfilled' && result.value).length
  }

  /**
   * Forget fits whose page no longer exists. The detach/destroy events are the
   * primary signal; this is the net underneath them for a browser that does not
   * deliver them. Entries younger than the grace period are kept.
   */
  prune(liveTargetIds: Iterable<string>): void {
    const live = new Set(liveTargetIds)
    const cutoff = this.#now() - PRUNE_GRACE_MS
    for (const [targetId, entry] of [...this.#entries]) {
      if (live.has(targetId) || entry.appliedAt > cutoff) continue
      this.#entries.delete(targetId)
      void this.#cdp.call('Target.detachFromTarget', { sessionId: entry.sessionId }).catch(() => undefined)
    }
  }

  /**
   * Stop listening and forget everything. No CDP traffic: this runs when the
   * browser connection is already gone, and the sessions died with it.
   */
  dispose(): void {
    for (const off of this.#unsubscribe) off()
    this.#unsubscribe.length = 0
    this.#entries.clear()
    this.#queues.clear()
  }

  #serial<T>(targetId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(targetId) ?? Promise.resolve()
    const run = previous.then(task)
    // The chain tail must never reject, or one failed call would poison every later one.
    const tail = run.then(() => undefined, () => undefined)
    this.#queues.set(targetId, tail)
    void tail.then(() => {
      if (this.#queues.get(targetId) === tail) this.#queues.delete(targetId)
    })
    return run
  }

  async #apply(targetId: string, width: number, height: number, deviceScaleFactor: unknown): Promise<ViewportFit> {
    const size = clampEmulatedViewport(width, height)
    const ratio = clampDeviceScaleFactor(deviceScaleFactor)
    const params = { width: size.width, height: size.height, deviceScaleFactor: ratio, mobile: false }
    let sessionId = this.#entries.get(targetId)?.sessionId
    if (sessionId !== undefined) {
      try {
        await this.#cdp.call('Emulation.setDeviceMetricsOverride', params, sessionId)
      } catch (error) {
        if (!GONE_RE.test(errorMessage(error))) throw error
        // The parked session vanished under us (its override with it): start over on a fresh one.
        this.#entries.delete(targetId)
        sessionId = undefined
      }
    }
    if (sessionId === undefined) {
      sessionId = await this.#attach(targetId)
      try {
        await this.#cdp.call('Emulation.setDeviceMetricsOverride', params, sessionId)
      } catch (error) {
        // Never leave behind a session that holds no override.
        await this.#cdp.call('Target.detachFromTarget', { sessionId }).catch(() => undefined)
        throw error
      }
    }
    const fit: ViewportFit = { width: size.width, height: size.height, deviceScaleFactor: ratio }
    this.#entries.set(targetId, { ...fit, sessionId, appliedAt: this.#now() })
    return fit
  }

  /** Re-send a drifted page's fit on its operation queue, then tell the caller its pictures are due again. */
  #refit(targetId: string): void {
    void this.#serial(targetId, async () => {
      // Read at its turn: an apply or a clear queued ahead of this has already had its say.
      const entry = this.#entries.get(targetId)
      if (entry === undefined) return
      try {
        await this.#forceSet(entry)
      } catch (error) {
        // The parked session is gone, and its override with it. Anything else is left to the hold limit.
        if (GONE_RE.test(errorMessage(error))) this.#entries.delete(targetId)
        return
      }
      try {
        this.#onRepaired?.(targetId)
      } catch {
        /* the callback only asks for a fresh picture */
      }
    }).catch(() => undefined)
  }

  /** Send the entry's override again in a way Chromium cannot dismiss as "unchanged". */
  async #forceSet(entry: FitEntry): Promise<void> {
    const params = { width: entry.width, height: entry.height, deviceScaleFactor: entry.deviceScaleFactor, mobile: false }
    const wider = clampEmulatedViewport(entry.width + 1, entry.height).width
    const nudged = wider !== entry.width ? wider : entry.width - 1
    await this.#cdp.call('Emulation.setDeviceMetricsOverride', { ...params, width: nudged }, entry.sessionId)
    await this.#cdp.call('Emulation.setDeviceMetricsOverride', params, entry.sessionId)
  }

  async #clear(targetId: string): Promise<boolean> {
    const entry = this.#entries.get(targetId)
    if (entry === undefined) return false
    // Explicit clear first; detaching below ends the override regardless, so a failure here is not fatal.
    await this.#cdp.call('Emulation.clearDeviceMetricsOverride', {}, entry.sessionId).catch(() => undefined)
    try {
      await this.#cdp.call('Target.detachFromTarget', { sessionId: entry.sessionId })
    } catch (error) {
      // Keep the entry so a retry can finish the job, unless the session is already gone.
      if (!GONE_RE.test(errorMessage(error))) throw error
    }
    this.#entries.delete(targetId)
    return true
  }

  async #attach(targetId: string): Promise<string> {
    let result: { sessionId?: string }
    try {
      result = await this.#cdp.call('Target.attachToTarget', { targetId, flatten: true }) as { sessionId?: string }
    } catch (error) {
      if (GONE_RE.test(errorMessage(error))) throw new TargetNotFoundError(targetId)
      throw error
    }
    if (typeof result.sessionId !== 'string' || result.sessionId === '') {
      throw new Error(`CDP did not return a session for ${targetId}`)
    }
    return result.sessionId
  }
}
