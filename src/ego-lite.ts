/**
 * src/ego-lite.ts — locating the official ego lite install for takeover mode.
 *
 * The plugin normally owns its runtime: `runtime/ego-linux` boots its own
 * Chromium on its own profile. On a machine where the official ego lite app is
 * installed and in use, that is the wrong browser to drive — it has no logins,
 * and the user sees a second window appear (issue #132).
 *
 * Takeover drives the already-running app instead. The official CLI is a
 * Windows/Electron `.exe`, which cannot be `egoBin` directly (`egoBin` is run as
 * `node <script>`), so the plugin ships a Node bridge (`bin/ego-lite-bridge.mjs`)
 * that translates the plugin's argv into `ego-browser.exe nodejs --sdk-path …`
 * calls and mirrors the SDK's stdout-from-stderr behaviour.
 *
 * Everything here is pure and injectable: discovery must be unit-testable on a
 * machine that has none of these paths.
 */
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Where each platform's installer puts the CLI, relative to a base dir. */
const WINDOWS_SUBPATH = ['Citro Labs', 'ego lite', 'Application']
const WINDOWS_EXE = 'ego-browser.exe'
const DARWIN_CANDIDATES = [
  '/Applications/ego lite.app/Contents/MacOS/ego-browser',
  '/Applications/Ego Lite.app/Contents/MacOS/ego-browser',
]
const LINUX_CANDIDATES = [
  '/opt/ego lite/ego-browser',
  '/usr/lib/ego lite/ego-browser',
  '/usr/local/bin/ego-browser',
]

export interface EgoLiteLookup {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  exists?: (path: string) => boolean
  readDir?: (path: string) => readonly string[]
}

/**
 * Compare two version-like directory names (`0.6.5.30`) numerically.
 *
 * The Windows installer keeps every version side by side and creates a
 * `Current` junction; `readdirSync` order is not guaranteed, so picking the
 * "last" entry would break after an upgrade.
 */
export function compareVersionNames(left: string, right: string): number {
  const a = left.split('.').map((part) => Number.parseInt(part, 10))
  const b = right.split('.').map((part) => Number.parseInt(part, 10))
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const l = Number.isFinite(a[i]) ? a[i] : -1
    const r = Number.isFinite(b[i]) ? b[i] : -1
    if (l !== r) return l - r
  }
  return 0
}

/** Version directories worth looking into, newest first. */
export function versionDirectories(entries: readonly string[]): string[] {
  return entries
    .filter((entry) => /^\d+(?:\.\d+)+$/.test(entry))
    .sort((a, b) => compareVersionNames(b, a))
}

/**
 * Absolute path to the official `ego-browser` CLI, or undefined when the app is
 * not installed (or cannot be read).
 *
 * @param opts.platform - defaults to the running platform; injected in tests.
 * @param opts.env - defaults to `process.env`.
 * @param opts.exists - injected so tests never touch the filesystem.
 * @param opts.readDir - injected for the same reason.
 */
export function discoverEgoLiteBinary(opts: EgoLiteLookup = {}): string | undefined {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const exists = opts.exists ?? existsSync
  const readDir = opts.readDir ?? ((path: string) => readdirSync(path))

  const firstExisting = (candidates: readonly string[]): string | undefined =>
    candidates.find((candidate) => candidate !== '' && exists(candidate))

  if (platform === 'darwin') return firstExisting(DARWIN_CANDIDATES)
  if (platform === 'linux') return firstExisting(LINUX_CANDIDATES)

  const bases = [
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs') : undefined,
  ].filter((base): base is string => typeof base === 'string' && base !== '')

  for (const base of bases) {
    const applicationDir = join(base, ...WINDOWS_SUBPATH)
    let entries: readonly string[] = []
    try {
      entries = readDir(applicationDir)
    } catch {
      continue
    }
    // Newest version directory first. `Current` is a junction to one of them and
    // is deliberately skipped: on a fresh install it can point at a version that
    // is still being written.
    for (const version of versionDirectories(entries)) {
      const candidate = join(applicationDir, version, WINDOWS_EXE)
      if (exists(candidate)) return candidate
    }
    // Fall back to a flat layout (some repacks drop the version directory).
    const flat = join(applicationDir, WINDOWS_EXE)
    if (exists(flat)) return flat
  }
  return undefined
}

/**
 * The Node bridge that stands in for the ego lite CLI.
 *
 * `egoBin` is executed as `node <path> …`, so takeover mode points it at
 * `bin/ego-lite-bridge.mjs` next to `lib/index.js`.
 */
export function bridgeScriptPath(packageRoot: string): string {
  return join(resolve(packageRoot), 'bin', 'ego-lite-bridge.mjs')
}

/**
 * Package root from the loaded module's URL (`<root>/lib/index.js`).
 *
 * Injected/kept separate so a test can assert the mapping without loading the
 * real file.
 */
export function packageRootFromModuleUrl(moduleUrl: string): string {
  return resolve(dirname(fileURLToPath(moduleUrl)), '..')
}
