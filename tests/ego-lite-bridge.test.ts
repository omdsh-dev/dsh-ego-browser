/**
 * The takeover bridge (issue #132).
 *
 * The bridge is the `egoBin` stand-in for the official ego lite CLI. Two of its
 * behaviours are what make takeover work at all, and both are easy to break
 * silently:
 *
 *  - the SDK writes the script's `console.log` to **stderr** and may exit
 *    non-zero even on success, so the sentinel (not the exit code) decides;
 *  - `--stop` / `--open` must never touch the user's own browser.
 */
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { planBridge, resolveDeps, runBridge, type BridgeChild } from '../src/worker/ego-lite-bridge.ts'

const SDK = 'C:/plugin/runtime/ego-browser/dist/out/index.js'
const EXE = 'C:/ego/ego-browser.exe'

function fakeChild(behaviour: {
  stdout?: string[]
  stderr?: string[]
  code?: number | null
  error?: Error
  script?: string
}): { child: BridgeChild; ended: () => string | undefined } {
  let script: string | undefined
  const child: BridgeChild = {
    onStdout: (listener) => { for (const chunk of behaviour.stdout ?? []) listener(chunk) },
    onStderr: (listener) => { for (const chunk of behaviour.stderr ?? []) listener(chunk) },
    onClose: (listener) => { queueMicrotask(() => listener(behaviour.code ?? 0)) },
    onError: (listener) => { if (behaviour.error !== undefined) queueMicrotask(() => listener(behaviour.error!)) },
    end: (value) => { script = value },
    kill: () => {},
  }
  return { child, ended: () => script }
}

describe('bridge argv plan (#132)', () => {
  it('runs the SDK with --sdk-path and forwards extra args', () => {
    expect(planBridge(['nodejs'], SDK)).toEqual({
      kind: 'run',
      args: ['nodejs', '--sdk-path', SDK],
    })
    expect(planBridge(['nodejs', '--timeout=5000'], SDK)).toEqual({
      kind: 'run',
      args: ['nodejs', '--sdk-path', SDK, '--timeout=5000'],
    })
  })

  it('refuses the resident executor instead of hanging on it', () => {
    const plan = planBridge(['nodejs', '--serve'], SDK)
    expect(plan.kind).toBe('reject')
    expect(plan.kind === 'reject' ? plan.message : '').toContain('residentExecutor=false')
  })

  it('never forwards --open / --stop / unknown subcommands to the app', () => {
    for (const argv of [['--open'], ['--stop'], ['--status'], ['upgrade'], []]) {
      const plan = planBridge(argv, SDK)
      expect(plan.kind).toBe('noop')
    }
    const stop = planBridge(['--stop'], SDK)
    expect(stop.kind === 'noop' ? stop.message : '').toContain('left running')
  })
})

describe('bridge sentinel mirroring (#132)', () => {
  it('mirrors sentinel lines from stderr to stdout and succeeds', async () => {
    const { child } = fakeChild({
      stderr: ['@@DSH_RESULT@@{"ok":true,"n":1}\n', 'noise\n'],
      code: 1,
    })
    const stdout: string[] = []
    const stderr: string[] = []
    const outcome = await runBridge({
      exe: EXE,
      sdkPath: SDK,
      argv: ['nodejs'],
      script: 'console.log(1)',
      spawnChild: () => child,
      stdout: (chunk) => stdout.push(chunk),
      stderr: (chunk) => stderr.push(chunk),
    })
    expect(outcome.sentinel).toBe(true)
    // A sentinel beats the SDK's unreliable exit code.
    expect(outcome.exitCode).toBe(0)
    expect(stdout.join('')).toContain('@@DSH_RESULT@@{"ok":true,"n":1}')
    expect(stderr.join('')).toContain('noise')
    expect(stderr.join('')).not.toContain('@@DSH_RESULT@@')
  })

  it('fails when the SDK produced no sentinel, keeping stderr for the classifier', async () => {
    const { child } = fakeChild({ stderr: ['Error: Task space not selected\n'], code: 1 })
    const stderr: string[] = []
    const outcome = await runBridge({
      exe: EXE,
      sdkPath: SDK,
      argv: ['nodejs'],
      script: '',
      spawnChild: () => child,
      stdout: () => {},
      stderr: (chunk) => stderr.push(chunk),
    })
    expect(outcome.sentinel).toBe(false)
    expect(outcome.exitCode).toBe(1)
    expect(stderr.join('')).toContain('Task space not selected')
  })

  it('treats a clean exit without a sentinel as a failure', async () => {
    const { child } = fakeChild({ code: 0 })
    const outcome = await runBridge({
      exe: EXE,
      sdkPath: SDK,
      argv: ['nodejs'],
      script: '',
      spawnChild: () => child,
      stdout: () => {},
      stderr: () => {},
    })
    expect(outcome.exitCode).toBe(1)
  })

  it('forwards the script to the child untouched', async () => {
    const { child, ended } = fakeChild({ stderr: ['@@DSH_RESULT@@{"ok":true}\n'] })
    const script = 'const x = await taskSpaces.list()\nconsole.log("@@DSH_RESULT@@" + JSON.stringify({ok:true}))\n'
    await runBridge({
      exe: EXE,
      sdkPath: SDK,
      argv: ['nodejs'],
      script,
      spawnChild: () => child,
      stdout: () => {},
      stderr: () => {},
    })
    expect(ended()).toBe(script)
  })

  it('does not spawn for a no-op subcommand', async () => {
    const spawnChild = vi.fn()
    const stderr: string[] = []
    const outcome = await runBridge({
      exe: EXE,
      sdkPath: SDK,
      argv: ['--stop'],
      script: '',
      spawnChild,
      stdout: () => {},
      stderr: (chunk) => stderr.push(chunk),
    })
    expect(spawnChild).not.toHaveBeenCalled()
    expect(outcome.exitCode).toBe(0)
    expect(stderr.join('')).toContain('left running')
  })
})

describe('bridge dependency resolution (#132)', () => {
  const selfUrl = pathToFileURL(join('/plugin', 'bin', 'ego-lite-bridge.mjs')).href

  it('defaults the SDK to the packed runtime and reads EGO_LITE_BIN', () => {
    const deps = resolveDeps({ EGO_LITE_BIN: EXE }, selfUrl)
    expect(deps.exe).toBe(EXE)
    expect(deps.sdkPath.replace(/\\/g, '/')).toMatch(/\/plugin\/runtime\/ego-browser\/dist\/out\/index\.js$/)
  })

  it('lets EGO_LITE_SDK override the packaged SDK', () => {
    expect(resolveDeps({ EGO_LITE_SDK: '/custom/sdk.js' }, selfUrl).sdkPath).toBe('/custom/sdk.js')
  })

  it('reports an empty exe when nothing is configured', () => {
    expect(resolveDeps({}, selfUrl).exe).toBe('')
  })
})
