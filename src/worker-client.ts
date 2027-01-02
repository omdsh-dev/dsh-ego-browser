/** Shared lazy worker client. Importing this module performs no I/O. */
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { EgoContext, ResolvedConfig } from './types.ts'
import type { FfmpegInstallationManager, FfmpegStatus } from './ffmpeg-installation.ts'
import { resolveEgoStateDir } from './login-import.ts'
import { readTaskSpaces } from './task-spaces-file.ts'
import { discoverDevToolsActivePort, resolveEgoProfileDir, type BrowserStateSource } from './worker/browser-endpoint.ts'

const WORKER_BIN = fileURLToPath(new URL('../bin/ego-cast-worker.mjs', import.meta.url))

export function castStatePath(): string {
  // Mirror the ego-lite runtime state dir across platforms so we find the
  // worker's ego-cast.json wherever it ran: Windows uses
  // %LOCALAPPDATA%\ego-lite-linux; POSIX uses $XDG_STATE_HOME (default
  // ~/.local/state)/ego-lite-linux. EGO_LINUX_STATE_DIR is already the state
  // root: the worker writes `<ENV>/ego-cast.json` there, so do not append
  // another `ego-lite-linux` layer (#97).
  const e = process.env
  if (e.EGO_LINUX_STATE_DIR) return join(e.EGO_LINUX_STATE_DIR, 'ego-cast.json')
  const isWin = process.platform === 'win32'
  const home = e.HOME || e.USERPROFILE || (isWin ? e.LOCALAPPDATA || '' : '/root')
  const stateHome = isWin
    ? (e.LOCALAPPDATA || `${home}\\AppData\\Local`)
    : (e.XDG_STATE_HOME || `${home}/.local/state`)
  return join(stateHome, 'ego-lite-linux', 'ego-cast.json')
}

/** Proxy a worker loopback endpoint. Returns null when the worker is unreachable. */
export async function proxyFrom(port: number, path: string): Promise<unknown> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(4000) })
    if (!r.ok) return null
    return await r.json()
  } catch {
    return null
  }
}

export interface ProxyPostResult {
  status: number
  body: unknown
}

/** Proxy a POST with a JSON body to the worker. Returns status and body, or null when unreachable. */
export async function proxyPost(port: number, path: string, body: unknown, timeoutMs = 4000): Promise<ProxyPostResult | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    return { status: r.status, body: await r.json().catch(() => ({ ok: false, error: `worker returned ${r.status}` })) }
  } catch {
    return null
  }
}

export interface WorkerState {
  port: number | null
  pid: number | null
}

/** Read the worker's { port, pid } from ego-cast.json, if any. */
export async function knownWorkerState(): Promise<WorkerState> {
  try {
    const { readFile } = await import('node:fs/promises')
    const state = JSON.parse(await readFile(castStatePath(), 'utf8')) as { port?: unknown; pid?: unknown }
    return {
      port: typeof state.port === 'number' ? state.port : null,
      pid: typeof state.pid === 'number' ? state.pid : null,
    }
  } catch {
    return { port: null, pid: null }
  }
}

/**
 * Whether a "fit to sidebar" may be in force on the worker. Set when the panel applies one; cleared
 * when the worker says it holds none or is gone. It only keeps idle hosts silent: with no fit applied,
 * finishing an agent script costs nothing extra.
 */
let viewportFitMayBeActive = false
/** Counts applies, so a repair that raced one never disarms the hint on an answer older than the apply. */
let viewportFitEpoch = 0

/** The panel just applied a fit (see EGO_VIEWPORT_ROUTE). */
export function noteViewportFitApplied(): void {
  viewportFitMayBeActive = true
  viewportFitEpoch += 1
}

/** @internal for tests */
export function viewportFitHinted(): boolean {
  return viewportFitMayBeActive
}

/**
 * After an agent script finished, ask the running worker to check that its fitted pages still carry
 * their fit. Another CDP session's screenshot (the agent's own `ego_screenshot`) rewrites a page's
 * device emulation and leaves the fit without its pixel ratio, or gone, while the worker still
 * reports it; the worker repairs only the pages that really drifted.
 *
 * A no-op unless a fit was applied; never spawns a worker; never throws.
 */
export async function repairViewportFit(): Promise<void> {
  if (!viewportFitMayBeActive) return
  const epoch = viewportFitEpoch
  try {
    const { port, pid } = await knownWorkerState()
    if (port === null || !isProcessAlive(pid)) {
      if (epoch === viewportFitEpoch) viewportFitMayBeActive = false // no worker, no fit: the override died with it
      return
    }
    const result = await proxyPost(port, '/api/viewport/repair', {}, 5000)
    if ((result?.body as { fits?: unknown } | undefined)?.fits === 0 && epoch === viewportFitEpoch) viewportFitMayBeActive = false
  } catch {
    // best effort: the next script's turn will try again
  }
}

/** Is a process with this pid alive? (false for our own / empty / signals fail) */
export function isProcessAlive(pid: number | null): boolean {
  if (!pid || pid <= 0) return false
  try {
    process.kill(pid, 0) // signal 0 = existence probe, no side effect
    return true
  } catch (err) {
    const e = err as NodeJS.ErrnoException
    return e && e.code === 'EPERM' // exists but not ours to signal
  }
}

interface CaptureConfigPayload {
  captureBackend: ResolvedConfig['captureBackend']
  ffmpegFallbackReason: string
  streamProfile: ResolvedConfig['streamProfile']
  cdpFps: number
  cdpQuality: number
  cdpMaxWidth: number
  cdpBackstopIntervalMs: number
  ffmpegFps: number
  ffmpegMaxWidth: number
  ffmpegBitrateKbps: number
  ffmpegEncoder: ResolvedConfig['ffmpegEncoder']
  ffmpegPath: string
  ffmpegResolvedPath: string
}

export function captureConfig(cfg: ResolvedConfig, ffmpegManager: FfmpegInstallationManager | null): CaptureConfigPayload {
  const ffmpegStatus: FfmpegStatus | undefined = ffmpegManager?.status()
  const unavailable = cfg.captureBackend === 'ffmpeg' && !ffmpegStatus?.canSelectFfmpeg
  return {
    captureBackend: unavailable ? 'cdp' : cfg.captureBackend,
    ffmpegFallbackReason: unavailable ? (ffmpegStatus?.reason || 'FFmpeg is unavailable') : '',
    streamProfile: cfg.streamProfile,
    cdpFps: cfg.cdpFps,
    cdpQuality: cfg.cdpQuality,
    cdpMaxWidth: cfg.cdpMaxWidth,
    cdpBackstopIntervalMs: cfg.cdpBackstopIntervalMs,
    ffmpegFps: cfg.ffmpegFps,
    ffmpegMaxWidth: cfg.ffmpegMaxWidth,
    ffmpegBitrateKbps: cfg.ffmpegBitrateKbps,
    ffmpegEncoder: cfg.ffmpegEncoder,
    ffmpegPath: cfg.ffmpegPath,
    ffmpegResolvedPath: ffmpegStatus?.canSelectFfmpeg ? (ffmpegStatus.path || '') : '',
  }
}

export type EnsureWorker = () => Promise<number | null>

/**
 * Environment for the ego-cast worker child.
 *
 * The cast worker is the READ-ONLY observation half of the panel. When the
 * host operator points the panel at an already-running external browser (e.g.
 * a cloak container's CDP), they set `EGO_CAST_CDP_URL` — an `http(s)://host:port`
 * base (preferred; the worker re-resolves the live wsUrl from /json/version so
 * a browser/GUID restart auto-recovers), a bare `host:port`, or a literal
 * `ws://` endpoint.
 *
 * We map it to `EGO_LINUX_CDP_URL` ONLY for this child so the observation
 * worker attaches to that browser. We deliberately do NOT set EGO_LINUX_CDP_URL
 * in the host/automation environment: the vendored automation runtime
 * (runtime/ego-linux/src/chrome.mjs) reads the same var, and hijacking it there
 * would repoint the AGENT's browser too. Scoping to the worker child keeps the
 * observation target independent of the automation target.
 *
 * Return ONLY the one deliberate key. The subprocess service merges spec.env
 * over its own scrubbed parent base (dsh-subprocess scrubbedParentEnv), which
 * strips DSH_* managed facts and credential-shaped names; spreading the full
 * parent process.env here would re-inject those stripped keys (notably the
 * managed DSH_SUBPROCESS_RUNNER selector) and break the spawn.
 */
function castWorkerEnv(): NodeJS.ProcessEnv | undefined {
  const target = process.env.EGO_CAST_CDP_URL
  if (!target || target.trim() === '') return undefined
  return { EGO_LINUX_CDP_URL: target.trim() }
}

/**
 * Ensure a single ego-cast worker is running (idempotent). Launches it via
 * ctx.subprocess. Re-spawns whenever the previous worker is found dead (its
 * pid no longer alive or its /api/health does not answer), so a crashed
 * worker is brought back without a host restart. Spawn is rate-limited to
 * avoid hot-looping while a headless container has no browser yet.
 */
export function makeEnsureWorker(ctx: EgoContext, cfg: ResolvedConfig, ffmpegManager: FfmpegInstallationManager | null): EnsureWorker {
  let lastAttempt = 0
  let attemptInFlight = false
  let backoffMs = 8000
  async function launchedWorkerPort(): Promise<number | null> {
    const state = await knownWorkerState()
    if (state.pid === null || !isProcessAlive(state.pid)) return null
    const alive = await proxyFrom(state.port!, '/api/health')
    return alive ? state.port : null
  }
  return async function ensureWorker(): Promise<number | null> {
    const running = await launchedWorkerPort()
    if (running !== null) {
      backoffMs = 8000
      return running
    }
    // Worker is dead or not yet up; spawn one with a monotonic backoff. A
    // stuck state path used to re-spawn forever (issue #97); never overlap
    // spawn attempts here either.
    if (attemptInFlight) return null
    const now = Date.now()
    if (now - lastAttempt < backoffMs) return null
    lastAttempt = now
    attemptInFlight = true
    try {
      // Pass the current cast config to the worker as a JSON argv arg so it
      // starts with the right screencast parameters without needing an
      // extra round-trip POST. The worker reads process.argv[2].
      await ffmpegManager?.check({ configuredPath: cfg.ffmpegPath, requestedEncoder: cfg.ffmpegEncoder }).catch(() => null)
      const initCfg = JSON.stringify(captureConfig(cfg, ffmpegManager))
      let workerExited = false
      const handle = ctx.subprocess.spawn({
        argv: [process.execPath, WORKER_BIN, initCfg],
        // cwd is required by the dsh-subprocess provider on DSH >= 0.1.5 —
        // omitting it throws inside spawn() and the catch below swallowed it
        // silently, making the watch panel never start (issue #34 defect 1).
        cwd: process.cwd(),
        // Electron hosts (DSH Desktop): process.execPath is the Electron
        // binary; children need ELECTRON_RUN_AS_NODE=1 or they boot as a
        // second Electron app (issue #42). Mirror of resolveEgoEnv's guard —
        // inlined here because cast-server cannot import from index.ts
        // (circular import). Only the Electron key is added on top of
        // castWorkerEnv()'s single key, never a full `...process.env`
        // spread: the subprocess service merges spec.env over its own
        // scrubbed parent base, so spreading raw process.env here would
        // re-inject the credential-shaped/DSH_* keys that base deliberately
        // strips (see castWorkerEnv()'s doc comment above).
        env: {
          ...((process.versions as { electron?: string }).electron
            ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE ?? '1' }
            : {}),
          ...castWorkerEnv(),
        },
        stdio: {
          stdin: { data: '' },
          stdout: { maxBytes: 8192 },
          stderr: { maxBytes: 4096 },
        },
        graceMs: 12_000,
      })
      handle.done.finally(() => { workerExited = true }).catch(() => null)
      const deadline = Date.now() + 8000
      while (!workerExited && Date.now() < deadline) {
        const ready = await launchedWorkerPort()
        if (ready !== null) {
          backoffMs = 8000
          return ready
        }
        if (workerExited) break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      backoffMs = Math.min(backoffMs * 2, 60_000)
      return null
    } catch {
      backoffMs = Math.min(backoffMs * 2, 60_000)
      return null
    } finally {
      attemptInFlight = false
    }
  }
}

export interface TaskSpaceGroup { readonly name: string; readonly targetIds: readonly string[] }

/** Read-only membership metadata; never reconcile, prune, or mutate task spaces. */
export async function readTaskSpaceGroups(): Promise<readonly TaskSpaceGroup[]> {
  return (await readTaskSpaces(resolveEgoStateDir())).map(({ name, targetIds }) => ({ name, targetIds }))
}

export interface BrowserProcessState {
  running: boolean
  headless?: boolean
  /** How readBrowserStateWithFallback() established `running`; absent when not running. */
  source?: Exclude<BrowserStateSource, 'env'>
}

/** Read browser metadata without launching the browser or the cast worker. */
export async function readBrowserState(): Promise<BrowserProcessState> {
  try {
    const { readFile } = await import('node:fs/promises')
    const state = JSON.parse(await readFile(join(resolveEgoStateDir(), 'browser.json'), 'utf8')) as { pid?: unknown; headless?: unknown }
    const running = typeof state.pid === 'number' && isProcessAlive(state.pid)
    return { running, ...(typeof state.headless === 'boolean' ? { headless: state.headless } : {}) }
  } catch {
    return { running: false }
  }
}

// The TUI panel and /api/ego/spaces refresh every couple of seconds, and with
// browser.json gone every refresh re-ran the DevToolsActivePort probe, so a
// machine with a stale DevToolsActivePort paid the full probe timeout on every
// refresh. Remember the probe outcome for a short TTL so those refreshes
// coalesce. Only the *fallback* result is cached: a valid browser.json read
// short-circuits in readBrowserStateWithFallback() and never touches this.
const FALLBACK_PROBE_TTL_MS = 2000
let fallbackProbeTtlMs = FALLBACK_PROBE_TTL_MS
let fallbackProbe: { found: boolean; state: BrowserProcessState; at: number } | null = null

/**
 * Test hook: forget the cached fallback probe and optionally shrink the TTL,
 * so the cache cannot outlive a test (or a test can prove it expires).
 */
export function resetBrowserStateFallbackCache(ttlMs = FALLBACK_PROBE_TTL_MS): void {
  fallbackProbe = null
  fallbackProbeTtlMs = ttlMs
}

/**
 * readBrowserState() plus the worker's DevToolsActivePort fallback, for every
 * host path where `running` gates behaviour (#123). browser.json can be gone
 * while Chrome lives, and trusting it alone short-circuited the panel to "no
 * live agent browser" without ever starting the worker that could attach.
 * Read-only, like the worker: it reports no pid and never writes browser.json,
 * because `--stop` kills whatever pid that file names.
 */
export async function readBrowserStateWithFallback(): Promise<BrowserProcessState> {
  const state = await readBrowserState()
  if (state.running) return { ...state, source: 'state-file' }
  const now = Date.now()
  if (fallbackProbe && now - fallbackProbe.at < fallbackProbeTtlMs) {
    // The fresh browser.json read already happened above. When the cached
    // probe found nothing, that read (including a dead file's `headless`)
    // is what a new probe would answer with anyway; when it found a browser,
    // replay the remembered result.
    return fallbackProbe.found ? fallbackProbe.state : state
  }
  const found = await discoverDevToolsActivePort(resolveEgoProfileDir())
  // A dead state file's `headless` describes an earlier browser, so drop it.
  const result = found ? { running: true, source: 'devtools-active-port' as const } : state
  fallbackProbe = { found: found !== null, state: result, at: now }
  return result
}

/** Fetch one PNG without starting a worker or subscribing to its live stream. */
export async function requestSnapshot(port: number, targetId: string, maxWidth: number): Promise<Uint8Array | null> {
  try {
    const query = new URLSearchParams({ targetId, maxWidth: String(maxWidth) })
    const response = await fetch(`http://127.0.0.1:${port}/api/snapshot?${query}`, { signal: AbortSignal.timeout(15_000) })
    if (!response.ok) return null
    return new Uint8Array(await response.arrayBuffer())
  } catch {
    return null
  }
}
