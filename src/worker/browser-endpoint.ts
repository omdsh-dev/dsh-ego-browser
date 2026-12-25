/**
 * Read-only discovery of the agent browser's DevTools endpoint, shared by the
 * cast worker and the host so both answer "is a browser alive?" the same way
 * (#123). Importing this module performs no I/O.
 *
 * browser.json, written by the vendored runtime, stays the primary record, but
 * it cannot be the only one: the runtime's stopBrowser() removes it even when
 * the browser survived the stop, and a crash between launching Chrome and
 * writing the file leaves the same hole. The worker then never attached and
 * the watch panel stayed blank while Chrome ran. Chrome itself publishes
 * `<profile>/DevToolsActivePort` for its DevTools endpoint; that is the
 * fallback.
 *
 * Everything here only reads. No pid is derived and browser.json is never
 * written: `ego-browser --stop` kills the pid that file names, so a guessed one
 * could take down an unrelated process.
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Where a browser endpoint came from: `env` is the EGO_LINUX_CDP_URL override,
 * `state-file` the runtime's browser.json, `devtools-active-port` the
 * profile's DevToolsActivePort fallback.
 */
export type BrowserStateSource = 'env' | 'state-file' | 'devtools-active-port'

export interface BrowserEndpoint {
  wsUrl: string
  /** DevTools HTTP port; null for an EGO_LINUX_CDP_URL override. */
  port: number | null
  source: BrowserStateSource
}

/**
 * The runtime's browser profile, mirroring runtime/ego-linux/src/paths.mjs
 * (PROFILE_DIR). EGO_LINUX_PROFILE may point anywhere, so it always wins over
 * the default location.
 */
export function resolveEgoProfileDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (env.EGO_LINUX_PROFILE) return env.EGO_LINUX_PROFILE
  const dataHome = platform === 'win32'
    ? env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    : env.XDG_DATA_HOME || join(home, '.local', 'share')
  return join(dataHome, 'ego-lite-linux', 'profile')
}

export interface DevToolsActivePort {
  port: number
  /** Browser target path from line 2, e.g. `/devtools/browser/<id>`. */
  browserPath: string
  wsUrl: string
}

/**
 * Parse Chrome's DevToolsActivePort: line 1 is the TCP port, line 2 the
 * browser target path. A file without a well-formed line 2 is rejected rather
 * than half-trusted, because that path is what proves a listener on the port is
 * this profile's browser and not whatever took the port over.
 */
export function parseDevToolsActivePortFile(text: unknown): DevToolsActivePort | null {
  if (typeof text !== 'string') return null
  const [portLine = '', pathLine = ''] = text.split(/\r?\n/, 2).map((line) => line.trim())
  if (!/^\d{1,5}$/.test(portLine)) return null
  const port = Number(portLine)
  if (port < 1 || port > 65535) return null
  if (!/^\/devtools\/browser\/[\w-]+$/.test(pathLine)) return null
  return { port, browserPath: pathLine, wsUrl: `ws://127.0.0.1:${port}${pathLine}` }
}

/**
 * Ask a DevTools endpoint for its browser WebSocket URL: the same short
 * /json/version probe the runtime trusts (chrome.mjs probe()).
 */
export async function probeDevToolsEndpoint(port: number, timeoutMs = 1500): Promise<string | null> {
  return probeDevToolsBase(`http://127.0.0.1:${port}`, timeoutMs)
}

async function probeDevToolsBase(base: string, timeoutMs = 1500): Promise<string | null> {
  try {
    const response = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) return null
    const info = await response.json() as { webSocketDebuggerUrl?: unknown } | null
    const wsUrl = info?.webSocketDebuggerUrl
    return typeof wsUrl === 'string' && wsUrl !== '' ? wsUrl : null
  } catch {
    return null
  }
}

function urlPath(value: string): string | null {
  try {
    return new URL(value).pathname
  } catch {
    return null
  }
}

/**
 * Find a live browser through `<profileDir>/DevToolsActivePort`. The file
 * outlives a crashed browser, so it is only believed when its port answers
 * /json/version AND names the browser id the file recorded; otherwise a stale
 * file, or a port since reused by another Chrome, would attach the panel to the
 * wrong browser.
 */
export async function discoverDevToolsActivePort(profileDir: string, timeoutMs = 1500): Promise<{ wsUrl: string; port: number } | null> {
  let entry: DevToolsActivePort | null
  try {
    entry = parseDevToolsActivePortFile(await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8'))
  } catch {
    return null
  }
  if (!entry) return null
  const live = await probeDevToolsEndpoint(entry.port, timeoutMs)
  if (!live || urlPath(live) !== entry.browserPath) return null
  return { wsUrl: entry.wsUrl, port: entry.port }
}

/** The DevTools port browser.json records, if it records one. */
async function readStatePort(stateFile: string): Promise<number | null> {
  try {
    const state = JSON.parse(await readFile(stateFile, 'utf8')) as { port?: unknown } | null
    const port = state?.port
    return typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 ? port : null
  } catch {
    return null
  }
}

/**
 * The worker's discovery order: an explicit EGO_LINUX_CDP_URL, then
 * browser.json when its port answers, then DevToolsActivePort. The fallback
 * only runs when the state file is absent, unparseable or names a dead port,
 * so a valid browser.json keeps precedence.
 */
export async function resolveBrowserEndpoint(options: {
  stateFile: string
  /** Defaults to resolveEgoProfileDir(env). */
  profileDir?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}): Promise<BrowserEndpoint | null> {
  const env = options.env ?? process.env
  const target = env.EGO_LINUX_CDP_URL?.trim()
  if (target) {
    if (/^wss?:\/\//i.test(target)) return { wsUrl: target, port: null, source: 'env' }
    // Re-resolve on reconnect: the browser id rotates on container restarts.
    // Never fall back to a different browser when the explicit target is down.
    const base = target.replace(/\/+$/, '')
    const wsUrl = await probeDevToolsBase(/^https?:\/\//i.test(base) ? base : `http://${base}`, options.timeoutMs)
    return wsUrl && /^wss?:\/\//i.test(wsUrl) ? { wsUrl, port: null, source: 'env' } : null
  }
  const port = await readStatePort(options.stateFile)
  if (port !== null) {
    const wsUrl = await probeDevToolsEndpoint(port, options.timeoutMs)
    if (wsUrl) return { wsUrl, port, source: 'state-file' }
  }
  const found = await discoverDevToolsActivePort(options.profileDir ?? resolveEgoProfileDir(env), options.timeoutMs)
  return found ? { ...found, source: 'devtools-active-port' } : null
}
