/**
 * Takeover wiring (issue #132): what changes when `runtimeMode = egoLite`.
 *
 * Takeover drives the user's own ego lite app, so three things must hold or the
 * feature is actively harmful:
 *
 *  - the plugin must never stop that app (`--stop`, idle reaper, unmount);
 *  - the "is a browser running?" probe must ask the app, not look for the
 *    bundled runtime's `browser.json` (there is none in takeover mode);
 *  - `ego_tabs list` must pin a task space, because the official SDK scopes
 *    `browser.listTabs()` to one and throws without it.
 */
import { describe, expect, it, vi } from 'vitest'
import { apply, resolveEgoEnv, resetTakeoverProbeForTests, stopAgentBrowser, tabsScript } from '../src/index.ts'
import type { EgoContext, ResolvedConfig, SpawnSpec, ToolExec } from '../src/types.ts'

vi.mock('../src/ffmpeg-installation.ts', () => ({
  getSharedFfmpegInstallationManager: () => ({ check: async () => ({}) }),
}))

const BRIDGE_SUFFIX = 'ego-lite-bridge.mjs'

type RegisteredTool = {
  name: string
  execute(args: Record<string, unknown>, exec: ToolExec): Promise<unknown>
}

/** Spawn recorder; `stdout` is what every child prints. */
function bench(options: { stdout?: string; exitCode?: number } = {}) {
  const tools = new Map<string, RegisteredTool>()
  const spawns: SpawnSpec[] = []
  const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
  const ctx = {
    tools: { register: (tool: RegisteredTool) => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    subprocess: {
      spawn: (spec: SpawnSpec) => {
        spawns.push(spec)
        return {
          done: Promise.resolve({ exitCode: options.exitCode ?? 0, signal: null }),
          collected: { stdout: reader(options.stdout ?? ''), stderr: reader('') },
        }
      },
    },
    get: () => undefined,
    effect: (factory: () => unknown, label?: string) => {
      if (label === 'ego-browser: idle reaper') {
        try { factory() } catch { /* the reaper only needs to be constructible */ }
      }
    },
    inject: () => {},
    on: () => () => {},
  }
  const exec = { signal: new AbortController().signal, callId: 'test', name: '', arguments: {} } as ToolExec
  return {
    ctx: ctx as unknown as EgoContext,
    spawns,
    call: (name: string, args: Record<string, unknown> = {}) => tools.get(name)!.execute(args, exec),
  }
}

const takeoverConfig = { runtimeMode: 'egoLite' as const, chromePath: '/fake/chrome' }

describe('tabsScript space pin (#132)', () => {
  it('omits the pin for a bundled read-only list, and pins it on request', () => {
    expect(tabsScript({ action: 'list', space: 's' })).not.toContain('useOrCreate')
    expect(tabsScript({ action: 'list', space: 's', pinSpace: true })).toContain('useOrCreate("s")')
  })
})

describe('resolveEgoEnv in takeover mode (#132)', () => {
  it('passes the explicit CLI path to the bridge', () => {
    const env = resolveEgoEnv({ runtimeMode: 'egoLite', egoLitePath: 'C:/ego/ego-browser.exe' } as Partial<ResolvedConfig>)
    expect(env.EGO_LITE_BIN).toBe('C:/ego/ego-browser.exe')
  })

  it('leaves the bundled runtime env untouched', () => {
    expect(resolveEgoEnv({ chromePath: '/fake/chrome' }).EGO_LITE_BIN).toBeUndefined()
  })
})

describe('takeover reachability (#132)', () => {
  it('asks the app instead of reading browser.json, and answers "not running" when it does not reply', async () => {
    resetTakeoverProbeForTests()
    const b = bench({ stdout: '' })
    apply(b.ctx, takeoverConfig)
    const value = (await b.call('ego_tabs', { action: 'list' })) as Record<string, unknown>
    expect(value).toEqual({ ok: true, running: false, tabs: [], spaces: [] })
    expect(b.spawns).toHaveLength(1)
    expect(String(b.spawns[0]!.argv[1])).toContain(BRIDGE_SUFFIX)
    expect(b.spawns[0]!.argv[2]).toBe('nodejs')
  })

  it('goes on to list tabs (with a space pin) when the app answers', async () => {
    resetTakeoverProbeForTests()
    const b = bench({ stdout: '@@DSH_RESULT@@{"ok":true,"spaces":0}\n' })
    apply(b.ctx, takeoverConfig)
    await b.call('ego_tabs', { action: 'list' })
    // Probe first, then the real script.
    expect(b.spawns.length).toBeGreaterThanOrEqual(2)
    const script = String(b.spawns[b.spawns.length - 1]!.stdio.stdin.data)
    expect(script).toContain('useOrCreate')
  })

  it('keeps the bundled probe path untouched', async () => {
    const b = bench({ stdout: '' })
    apply(b.ctx, { chromePath: '/fake/chrome' })
    const value = (await b.call('ego_tabs', { action: 'list' })) as Record<string, unknown>
    expect(value.running).toBe(false)
    // No takeover spawn: the bundled probe reads the state file instead.
    expect(b.spawns).toHaveLength(0)
  })
})

describe('stop is a no-op in takeover mode (#132)', () => {
  it('reports takeover instead of pretending a stop happened, and spawns nothing', async () => {
    const b = bench()
    const result = await stopAgentBrowser(b.ctx, {
      egoBin: 'C:/plugin/bin/ego-lite-bridge.mjs',
      runtimeMode: 'egoLite',
    })
    expect(result).toEqual({ ok: true, stopped: false, reason: 'takeover' })
    expect(b.spawns).toHaveLength(0)
  })

  it('still takes the bundled path when the runtime is bundled', async () => {
    const b = bench({ exitCode: 0 })
    const result = await stopAgentBrowser(b.ctx, { egoBin: 'C:/plugin/bin/ego-linux.mjs', runtimeMode: 'bundled' })
    // No browser.json on this machine, so the bundled path reports "not-running"
    // (never "takeover") and spawns nothing — that is the pre-existing contract.
    expect(result).toEqual({ ok: true, stopped: false, reason: 'not-running' })
    expect(b.spawns).toHaveLength(0)
  })
})

describe('ego_status reporting (#132)', () => {
  it('names the runtime and whether the ego lite app answered', async () => {
    resetTakeoverProbeForTests()
    const b = bench({ stdout: '@@DSH_RESULT@@{"ok":true,"spaces":2}\n' })
    apply(b.ctx, takeoverConfig)
    const status = (await b.call('ego_status')) as Record<string, unknown>
    expect(status.runtime).toBe('egoLite')
    expect(status.available).toBe(true)
    expect(status.egoLite).toMatchObject({ reachable: true })
  })

  it('reports the bundled runtime by default', async () => {
    const b = bench({ stdout: 'ego-browser 0.x\n' })
    apply(b.ctx, { chromePath: '/fake/chrome' })
    const status = (await b.call('ego_status')) as Record<string, unknown>
    expect(status.runtime).toBe('bundled')
    expect(status.egoLite).toBeUndefined()
  })
})
