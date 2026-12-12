/**
 * External-runtime compatibility (issue #132).
 *
 * Pointing `egoBin` at a user-written Node bridge is how you drive the official
 * ego lite app, and it needs no settings of its own — but two behaviours here
 * were written for the bundled runtime and break under such a bridge:
 *
 *  - the #134 read-only guard read `browser.json`, which an external runtime
 *    never writes, so `ego_tabs` answered "not running" without ever asking it;
 *  - the #134 list script stopped pinning a task space, and the official SDK
 *    scopes `browser.listTabs()` to one (`Task space not selected`).
 *
 * `isExternalRuntime` derives the mode from `egoBin` itself, so no new setting is
 * involved.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  apply,
  isExternalRuntime,
  resetExternalProbeForTests,
  tabsScript,
} from '../src/index.ts'
import type { EgoContext, SpawnSpec, ToolExec } from '../src/types.ts'

vi.mock('../src/ffmpeg-installation.ts', () => ({
  getSharedFfmpegInstallationManager: () => ({ check: async () => ({}) }),
}))

const BRIDGE = '/tmp/ego-cli-bridge.mjs'

type RegisteredTool = {
  name: string
  execute(args: Record<string, unknown>, exec: ToolExec): Promise<unknown>
}

function bench(options: { stdout?: string } = {}) {
  const tools = new Map<string, RegisteredTool>()
  const spawns: SpawnSpec[] = []
  const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
  const ctx = {
    tools: { register: (tool: RegisteredTool) => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    subprocess: {
      spawn: (spec: SpawnSpec) => {
        spawns.push(spec)
        return {
          done: Promise.resolve({ exitCode: 0, signal: null }),
          collected: { stdout: reader(options.stdout ?? ''), stderr: reader('') },
        }
      },
    },
    get: () => undefined,
    effect: (factory: () => unknown, label?: string) => {
      if (label === 'ego-browser: idle reaper') { try { factory() } catch { /* constructible is enough */ } }
    },
    inject: () => {},
    on: () => () => {},
  }
  const exec = { signal: new AbortController().signal, callId: 'test', name: '', arguments: {} } as ToolExec
  return { ctx: ctx as unknown as EgoContext, spawns, call: (name: string, args: Record<string, unknown> = {}) => tools.get(name)!.execute(args, exec) }
}

describe('isExternalRuntime (#132)', () => {
  it('is false for the vendored runtime, empty or unset values', () => {
    const bundled = '/plugin/runtime/ego-linux/bin/ego-browser.mjs'
    expect(isExternalRuntime({ egoBin: bundled }, bundled)).toBe(false)
    expect(isExternalRuntime({ egoBin: '' }, bundled)).toBe(false)
    expect(isExternalRuntime({ egoBin: '   ' }, bundled)).toBe(false)
  })

  it('is true for any other script, including a bridge next to the bundled one', () => {
    const bundled = '/plugin/runtime/ego-linux/bin/ego-browser.mjs'
    expect(isExternalRuntime({ egoBin: BRIDGE }, bundled)).toBe(true)
    expect(isExternalRuntime({ egoBin: '/plugin/runtime/ego-linux/bin/other.mjs' }, bundled)).toBe(true)
  })

  it('normalises the path before comparing, so ./x and x are the same runtime', () => {
    const bundled = '/plugin/runtime/ego-linux/bin/ego-browser.mjs'
    expect(isExternalRuntime({ egoBin: '/plugin/runtime/ego-linux/bin/../bin/ego-browser.mjs' }, bundled)).toBe(false)
  })
})

describe('tabsScript space pin (#132)', () => {
  it('keeps the bundled list side-effect free', () => {
    expect(tabsScript({ action: 'list', space: 's' })).not.toContain('useOrCreate')
  })

  it('pins the space for a list when the runtime needs one', () => {
    expect(tabsScript({ action: 'list', space: 's', pinSpace: true })).toContain('useOrCreate("s")')
  })

  it('leaves switch/open/close pinned either way', () => {
    for (const action of ['switch', 'open', 'close']) {
      expect(tabsScript({ action, targetId: 'T', url: 'u', space: 's' })).toContain('useOrCreate("s")')
    }
  })
})

describe('external runtime reachability (#132)', () => {
  it('asks the bridge instead of reading browser.json', async () => {
    resetExternalProbeForTests()
    const b = bench({ stdout: '' })
    apply(b.ctx, { egoBin: BRIDGE })
    const value = (await b.call('ego_tabs', { action: 'list' })) as Record<string, unknown>
    expect(value).toEqual({ ok: true, running: false, tabs: [], spaces: [] })
    expect(b.spawns).toHaveLength(1)
    expect(b.spawns[0]!.argv[1]).toBe(BRIDGE)
    expect(b.spawns[0]!.argv[2]).toBe('nodejs')
    expect(String(b.spawns[0]!.stdio.stdin.data)).toContain('taskSpaces.list()')
  })

  it('goes on to list tabs, with the space pinned, when the bridge answers', async () => {
    resetExternalProbeForTests()
    const b = bench({ stdout: '@@DSH_RESULT@@{"ok":true,"spaces":1}\n' })
    apply(b.ctx, { egoBin: BRIDGE })
    await b.call('ego_tabs', { action: 'list' })
    expect(b.spawns.length).toBe(2)
    expect(String(b.spawns[1]!.stdio.stdin.data)).toContain('useOrCreate')
  })

  it('keeps the bundled probe path when egoBin is the vendored runtime', async () => {
    resetExternalProbeForTests()
    const b = bench({ stdout: '' })
    apply(b.ctx, { chromePath: '/fake/chrome' })
    const value = (await b.call('ego_tabs', { action: 'list' })) as Record<string, unknown>
    expect(value.running).toBe(false)
    // No probe spawn: the bundled path reads the state file instead.
    expect(b.spawns).toHaveLength(0)
  })

  it('caches the probe so a render loop does not spawn per call', async () => {
    resetExternalProbeForTests()
    const b = bench({ stdout: '' })
    apply(b.ctx, { egoBin: BRIDGE })
    await b.call('ego_tabs', { action: 'list' })
    await b.call('ego_tabs', { action: 'list' })
    expect(b.spawns).toHaveLength(1)
  })
})
