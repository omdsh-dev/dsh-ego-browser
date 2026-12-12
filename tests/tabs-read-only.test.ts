import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  apply,
  resetTabsListBrowserProbeForTests,
  setTabsListBrowserProbeForTests,
  tabsScript,
} from '../src/index.ts'
import type { EgoContext, SpawnSpec, ToolExec } from '../src/types.ts'

vi.mock('../src/ffmpeg-installation.ts', () => ({
  getSharedFfmpegInstallationManager: () => ({ check: async () => ({}) }),
}))

type RegisteredTool = {
  name: string
  description: string
  execute(args: Record<string, unknown>, exec: ToolExec): Promise<unknown>
}
function reader(text: string) { return { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) } }
function bench() {
  const tools = new Map<string, RegisteredTool>(), cleanup: (() => void)[] = []
  const spawn = vi.fn((_spec: SpawnSpec) => ({ done: Promise.resolve({ exitCode: 0, signal: null }),
    collected: { stdout: reader('@@DSH_RESULT@@{"ok":true}'), stderr: reader('') } }))
  const ctx = {
    tools: { register: (tool: RegisteredTool) => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    subprocess: { spawn },
    get: () => undefined,
    effect: (factory: () => unknown, label?: string) => {
      if (label === 'ego-browser: idle reaper') {
        const dispose = factory(); if (typeof dispose === 'function') cleanup.push(dispose as () => void)
      }
    },
    inject: (names: readonly string[], callback: (ctx: unknown) => void) => {
      const service = names[0] === 'tuiStatus' ? { tuiStatus: { setField: vi.fn() } }
        : names[0] === 'tuiToast' ? { tuiToast: { show: vi.fn() } } : undefined
      if (service) callback({ ...service, effect: (factory: () => unknown) => {
        const dispose = factory(); if (typeof dispose === 'function') cleanup.push(dispose as () => void)
      } })
    },
  }
  apply(ctx as unknown as EgoContext, { chromePath: '/fake/chrome' })
  const exec = { signal: new AbortController().signal, callId: 'test', name: '', arguments: {} } as ToolExec
  return {
    tools,
    spawn,
    call: (name: string, args: Record<string, unknown> = {}) => tools.get(name)!.execute(args, exec),
    dispose: () => cleanup.reverse().forEach(fn => fn()),
  }
}

beforeEach(() => {
  setTabsListBrowserProbeForTests(vi.fn(async () => ({ running: false })))
})
afterEach(() => {
  resetTabsListBrowserProbeForTests()
  vi.restoreAllMocks()
})

describe('ego_tabs list is read-only (issue #134)', () => {
  it('answers a stopped browser without building or executing any script', async () => {
    const probe = vi.fn(async () => ({ running: false }))
    setTabsListBrowserProbeForTests(probe)
    const b = bench()
    const result = await b.call('ego_tabs', { action: 'list' })
    expect(result).toEqual({ ok: true, running: false, tabs: [], spaces: [] })
    expect(probe).toHaveBeenCalledTimes(1)
    expect(b.spawn).not.toHaveBeenCalled()
    b.dispose()
  })

  it('routes list through the normal path when the browser is running, with a read-only script', async () => {
    setTabsListBrowserProbeForTests(vi.fn(async () => ({ running: true })))
    const b = bench()
    const result = await b.call('ego_tabs', { action: 'list' })
    expect(result).toEqual({ ok: true })
    expect(b.spawn).toHaveBeenCalledTimes(1)
    const stdin = b.spawn.mock.calls[0]![0].stdio.stdin.data
    expect(stdin).not.toContain('useOrCreate')
    expect(stdin).toContain('await browser.listTabs()')
    expect(stdin).toContain('await taskSpaces.list()')
    b.dispose()
  })

  it('keeps the space pin for switch/open/close so those actions may still lazy-start', () => {
    expect(tabsScript({ action: 'switch', targetId: 'T1', space: 's' })).toContain('taskSpaces.useOrCreate("s")')
    expect(tabsScript({ action: 'open', url: 'https://example.com', space: 's' })).toContain('taskSpaces.useOrCreate("s")')
    expect(tabsScript({ action: 'close', targetId: 'T1', space: 's' })).toContain('taskSpaces.useOrCreate("s")')
    expect(tabsScript({ action: 'list', space: 's' })).not.toContain('useOrCreate')
  })

  it('documents list as read-only and the stopped-browser answer', () => {
    const b = bench()
    const tool = b.tools.get('ego_tabs')
    expect(tool, 'ego_tabs should be registered').toBeDefined()
    expect(tool!.description).toContain('read-only')
    expect(tool!.description).toContain('running:false')
    b.dispose()
  })
})
