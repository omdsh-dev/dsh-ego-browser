/**
 * src/worker/ego-lite-bridge.ts — the `egoBin` stand-in for takeover mode.
 *
 * The plugin always runs its runtime as `node <egoBin> <subcommand>`, and the
 * official ego lite CLI is a native `.exe`, so takeover needs a shim. This is
 * that shim, bundled to `bin/ego-lite-bridge.mjs`.
 *
 * It has one real job and three no-ops:
 *
 *   nodejs [--serve] [extras]  ->  ego-browser.exe nodejs --sdk-path <sdk> …
 *   --open                     ->  no-op: the ego lite window IS the window
 *   --stop                     ->  no-op: never close the user's own browser
 *   anything else              ->  no-op: never let an unfamiliar subcommand
 *                                  reach the user's app
 *
 * Two quirks of the official CLI are load-bearing here (measured on 0.6.5.30):
 *   - the SDK facades (`page` / `browser` / `taskSpaces`) only exist when
 *     `--sdk-path` points at our vendored SDK;
 *   - the script's `console.log` output arrives on **stderr**, and the process
 *     can exit non-zero even on success, so the sentinel — not the exit code —
 *     decides the outcome. The plugin parses stdout, so sentinel lines are
 *     mirrored there.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Lines the plugin's stdout parser looks for. */
const SENTINEL = /@@DSH_RESULT@@|@@EGO_TARGET@@/

export type BridgePlan =
  | { kind: 'run'; args: string[] }
  | { kind: 'noop'; message: string }
  | { kind: 'reject'; message: string }

/**
 * Decide what to do with the argv the plugin passed.
 *
 * Pure: no process, no filesystem. `--serve` is rejected rather than ignored
 * because the resident executor would otherwise hang waiting for frames that
 * this bridge cannot speak.
 */
export function planBridge(argv: readonly string[], sdkPath: string): BridgePlan {
  const sub = argv[0]
  if (sub === 'nodejs') {
    const rest = argv.slice(1)
    if (rest.includes('--serve')) {
      return {
        kind: 'reject',
        message:
          'ego-lite takeover: the resident executor (--serve) is not supported; set residentExecutor=false',
      }
    }
    return { kind: 'run', args: ['nodejs', '--sdk-path', sdkPath, ...rest] }
  }
  if (sub === '--open') {
    return {
      kind: 'noop',
      message: 'ego-lite takeover: the ego lite window already is the browser window',
    }
  }
  if (sub === '--stop') {
    return {
      kind: 'noop',
      message: 'ego-lite takeover: the ego lite app is left running (stop it from the app)',
    }
  }
  if (sub === undefined) {
    return { kind: 'noop', message: 'ego-lite takeover: no subcommand given' }
  }
  return { kind: 'noop', message: `ego-lite takeover: ignored ${argv.join(' ')}` }
}

/** Minimal child surface, so the mirroring loop is unit-testable. */
export interface BridgeChild {
  onStdout(listener: (chunk: string) => void): void
  onStderr(listener: (chunk: string) => void): void
  onClose(listener: (code: number | null) => void): void
  onError(listener: (error: Error) => void): void
  end(script: string): void
  kill(): void
}

export interface BridgeDeps {
  /** Absolute path to the ego lite CLI (`ego-browser.exe`). */
  exe: string
  /** Absolute path to the vendored SDK (`runtime/ego-browser/dist/out/index.js`). */
  sdkPath: string
  argv: readonly string[]
  script: string
  spawnChild: (exe: string, args: string[]) => BridgeChild
  stdout: (chunk: string) => void
  stderr: (chunk: string) => void
}

export interface BridgeOutcome {
  exitCode: number
  /** True when the SDK answered with a sentinel line. */
  sentinel: boolean
}

/**
 * Run one bridge invocation.
 *
 * Sentinel lines are mirrored to stdout and everything else on stderr stays on
 * stderr, so a failure still reaches the plugin's error classifier.
 */
export function runBridge(deps: BridgeDeps): Promise<BridgeOutcome> {
  const plan = planBridge(deps.argv, deps.sdkPath)
  if (plan.kind !== 'run') {
    deps.stderr(plan.message + '\n')
    return Promise.resolve({ exitCode: plan.kind === 'reject' ? 1 : 0, sentinel: plan.kind !== 'reject' })
  }
  return new Promise<BridgeOutcome>((settle) => {
    let sentinel = false
    let settled = false
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      // The sentinel is what the plugin parses; the SDK's exit code is unreliable
      // (it reports 1 for a script that printed a perfectly good result).
      settle({ exitCode: sentinel ? 0 : code === null ? 1 : code === 0 ? 1 : code, sentinel })
    }
    const child = deps.spawnChild(deps.exe, plan.args)
    child.onStdout((chunk) => {
      if (SENTINEL.test(chunk)) sentinel = true
      deps.stdout(chunk)
    })
    child.onStderr((chunk) => {
      for (const line of chunk.split('\n')) {
        if (line === '') continue
        if (SENTINEL.test(line)) {
          sentinel = true
          deps.stdout(line + '\n')
        } else {
          deps.stderr(line + '\n')
        }
      }
    })
    child.onError((error) => {
      deps.stderr(`${error.message}\n`)
      finish(1)
    })
    child.onClose((code) => finish(code))
    child.end(deps.script)
  })
}

/** Wrap a real child_process handle into BridgeChild. */
function wrapChild(handle: ReturnType<typeof spawn>): BridgeChild {
  return {
    onStdout: (listener) => handle.stdout?.on('data', (chunk) => listener(String(chunk))),
    onStderr: (listener) => handle.stderr?.on('data', (chunk) => listener(String(chunk))),
    onClose: (listener) => handle.on('close', (code) => listener(code)),
    onError: (listener) => handle.on('error', (error: Error) => listener(error)),
    end: (script) => handle.stdin?.end(script),
    kill: () => handle.kill(),
  }
}

function readStdin(): Promise<string> {
  return new Promise((settle) => {
    let text = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => {
      text += chunk
    })
    process.stdin.on('end', () => settle(text))
    process.stdin.on('error', () => settle(text))
  })
}

/** `EGO_LITE_BIN` / `EGO_LITE_SDK`, else the packaged layout next to `bin/`. */
export function resolveDeps(env: NodeJS.ProcessEnv, selfUrl: string): { exe: string; sdkPath: string } {
  const bridgeDir = dirname(fileURLToPath(selfUrl))
  const sdkPath =
    env.EGO_LITE_SDK !== undefined && env.EGO_LITE_SDK.trim() !== ''
      ? env.EGO_LITE_SDK
      : join(resolve(bridgeDir, '..'), 'runtime', 'ego-browser', 'dist', 'out', 'index.js')
  return { exe: (env.EGO_LITE_BIN ?? '').trim(), sdkPath }
}

async function main(): Promise<void> {
  const { exe, sdkPath } = resolveDeps(process.env, import.meta.url)
  const argv = process.argv.slice(2)
  const plan = planBridge(argv, sdkPath)
  if (plan.kind !== 'run') {
    process.stderr.write(plan.message + '\n')
    process.exitCode = plan.kind === 'reject' ? 1 : 0
    return
  }
  if (exe === '') {
    process.stderr.write(
      'ego-lite takeover: EGO_LITE_BIN is not set and no ego lite install was found; ' +
        'set egoLitePath in the plugin settings or install ego lite\n',
    )
    process.exitCode = 1
    return
  }
  if (!existsSync(exe)) {
    process.stderr.write(`ego-lite takeover: ego lite CLI not found at ${exe}\n`)
    process.exitCode = 1
    return
  }
  const script = await readStdin()
  const outcome = await runBridge({
    exe,
    sdkPath,
    argv,
    script,
    spawnChild: (file, args) => wrapChild(spawn(file, [...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })),
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
  })
  process.exitCode = outcome.exitCode
}

/** Only run when executed as a script; importing the module must stay inert. */
function isMain(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return pathToFileURL(resolve(entry)).href === import.meta.url
  } catch {
    return false
  }
}

if (isMain()) void main()
