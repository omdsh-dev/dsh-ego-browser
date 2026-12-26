/**
 * Tab keeper: what a sweep closes, what it never closes, and what the agent is told.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error jsdom comes without types
import { JSDOM } from 'jsdom'
import { resolveConfig } from '../src/config.ts'
import { classifyEgoFailure } from '../src/errors.ts'
import { resolveEgoEnv } from '../src/index.ts'
import {
  ClosedTabs, MEMORY_MIN_IDLE_MS, TAB_IN_USE_EXPRESSION, TabActivity, belongsToPerson, closedTabMessage,
  parsePsMemory, parseTasklistMemory, selectInactiveTabs, sweepTabs,
  type KeeperBrowser, type PageTarget, type SpaceOfTabs,
} from '../src/tab-keeper.ts'

const MIN = 60_000
const page = (targetId: string, url = `https://example.org/${targetId}`): PageTarget => ({ targetId, url, title: `Page ${targetId}` })
const space = (targetIds: string[], ownership = 'agent', name = 'dsh-agent'): SpaceOfTabs => ({ name, ownership, targetIds })

/** A browser with these tabs; `mb` per open tab, `busy` tabs hold unsaved input. */
function fakeBrowser(tabs: PageTarget[], opts: { busy?: string[]; mb?: number; broken?: string[] } = {}) {
  const open = new Map(tabs.map((tab) => [tab.targetId, tab]))
  const log: string[] = []
  const browser: KeeperBrowser = {
    pages: async () => [...open.values()],
    inUse: async (id) => {
      if (opts.broken?.includes(id)) throw new Error('page crashed')
      return opts.busy?.includes(id) === true
    },
    close: async (id) => { log.push(`close ${id}`); return open.delete(id) },
    blank: async (id) => { log.push(`blank ${id}`); open.set(id, { ...open.get(id)!, url: 'about:blank' }); return true },
    memoryMb: async () => 200 + [...open.values()].filter((tab) => tab.url !== 'about:blank').length * (opts.mb ?? 100),
    dispose: () => {},
  }
  return { browser, log, open }
}

const settle = async (): Promise<void> => {}

describe('which tabs are inactive', () => {
  const activity = (): TabActivity => {
    const a = new TabActivity()
    a.observe([page('a'), page('b'), page('c')], 0)
    return a
  }
  const select = (pages: PageTarget[], spaces: SpaceOfTabs[], a = activity(), now = 30 * MIN): string[] =>
    selectInactiveTabs({ pages, spaces, activity: a, now, idleMs: 30 * MIN }).map((tab) => tab.targetId)

  it('takes the longest unused first and leaves a used one', () => {
    const a = activity()
    a.touch('a', 5 * MIN)
    a.touch('c', 29 * MIN)
    expect(select([page('a'), page('b'), page('c')], [space(['a', 'b', 'c'])], a, 36 * MIN)).toEqual(['b', 'a'])
  })

  it('leaves blank tabs, tabs of no space, and tabs in the hands of a person', () => {
    expect(select([page('a', 'about:blank'), page('b'), page('c')], [space(['a', 'b'])])).toEqual(['b'])
    expect(select([page('a'), page('b')], [space(['a'], 'user'), space(['b'], 'agentDelegatedToUser')])).toEqual([])
    expect(select([page('a')], [space(['a']), space(['a'], 'user')])).toEqual([])
  })

  it('leaves a tab a person opened in the panel, and forgets the mark with the tab', () => {
    const a = activity()
    a.keep('a')
    expect(select([page('a'), page('b')], [space(['a', 'b'])], a)).toEqual(['b'])
    expect(belongsToPerson('a', [space(['a'])], a)).toBe(true)
    expect(belongsToPerson('b', [space(['a', 'b'])], a)).toBe(false)
    expect(belongsToPerson('c', [space(['c'], 'agentDelegatedToUser')], a)).toBe(true)
    a.observe([page('b')], 1)
    expect(a.isKept('a')).toBe(false)
  })

  it('counts a new tab and a changed address as use, and forgets closed tabs', () => {
    const a = activity()
    a.observe([page('a'), page('b', 'https://example.org/next'), page('d')], 20 * MIN)
    expect(a.lastUsed('a')).toBe(0)
    expect(a.lastUsed('b')).toBe(20 * MIN)
    expect(a.lastUsed('d')).toBe(20 * MIN)
    expect(a.lastUsed('c')).toBeUndefined()
  })

  it('a tab used before its first sweep is not counted as new again', () => {
    const a = new TabActivity()
    a.touch('x', 1 * MIN)
    a.observe([page('x')], 10 * MIN)
    expect(a.lastUsed('x')).toBe(1 * MIN)
  })
})

describe('a sweep', () => {
  const idle = (...ids: string[]): TabActivity => {
    const a = new TabActivity()
    a.observe(ids.map((id) => page(id)), 0)
    return a
  }

  it('does nothing without a limit', async () => {
    const b = fakeBrowser([page('a'), page('b')])
    const report = await sweepTabs({ browser: b.browser, spaces: [space(['a', 'b'])], activity: idle('a', 'b'), tabIdleMin: 0, memoryLimitMb: 0, now: () => 999 * MIN, settle })
    expect(report).toEqual({ closed: [], memoryMb: 0, overLimit: false })
    expect(b.log).toEqual([])
  })

  it('closes unused tabs, keeps one with typed text and one it cannot read', async () => {
    const b = fakeBrowser([page('a'), page('b'), page('c'), page('d')], { busy: ['b'], broken: ['c'] })
    const report = await sweepTabs({ browser: b.browser, spaces: [space(['a', 'b', 'c', 'd'])], activity: idle('a', 'b', 'c', 'd'), tabIdleMin: 30, memoryLimitMb: 0, now: () => 31 * MIN, settle })
    expect(b.log).toEqual(['close a', 'close d'])
    expect(report.closed.map((tab) => [tab.targetId, tab.reason])).toEqual([['a', 'idle'], ['d', 'idle']])
  })

  it('empties the last tab instead of closing it, because that would end the browser', async () => {
    const b = fakeBrowser([page('a'), page('b')])
    await sweepTabs({ browser: b.browser, spaces: [space(['a', 'b'])], activity: idle('a', 'b'), tabIdleMin: 30, memoryLimitMb: 0, now: () => 31 * MIN, settle })
    expect(b.log).toEqual(['close a', 'blank b'])
    expect(b.open.size).toBe(1)
  })

  it('over the memory limit closes the longest unused until it is well below', async () => {
    const tabs = ['a', 'b', 'c', 'd', 'e'].map((id) => page(id))
    const a = new TabActivity()
    tabs.forEach((tab, i) => a.observe(tabs.slice(0, i + 1), i * MIN))
    const b = fakeBrowser(tabs, { mb: 100 }) // 700 MB, limit 600: down to 540 means two tabs
    const report = await sweepTabs({ browser: b.browser, spaces: [space(tabs.map((tab) => tab.targetId))], activity: a, tabIdleMin: 0, memoryLimitMb: 600, now: () => 60 * MIN, settle })
    expect(b.log).toEqual(['close a', 'close b'])
    expect(report).toMatchObject({ memoryMb: 500, overLimit: false })
    expect(report.closed.every((tab) => tab.reason === 'memory')).toBe(true)
  })

  it('never closes a tab used in the last two minutes, and reports that it is still over', async () => {
    const b = fakeBrowser([page('a'), page('b')], { mb: 500 })
    const a = idle('a', 'b')
    const now = 10 * MIN
    a.touch('a', now - MEMORY_MIN_IDLE_MS + 1)
    a.touch('b', now - 1)
    const report = await sweepTabs({ browser: b.browser, spaces: [space(['a', 'b'])], activity: a, tabIdleMin: 0, memoryLimitMb: 300, now: () => now, settle })
    expect(b.log).toEqual([])
    expect(report).toMatchObject({ memoryMb: 1200, overLimit: true })
  })
})

describe('text and media in a tab', () => {
  let dom: { window: { document: Document; eval(code: string): unknown } }
  const inUse = (html: string, before?: (doc: Document) => void): boolean => {
    dom = new JSDOM(`<!doctype html><body>${html}</body>`, { runScripts: 'outside-only' })
    before?.(dom.window.document)
    return dom.window.eval(TAB_IN_USE_EXPRESSION) as boolean
  }
  it('sees typed text, a changed box and a chosen option, also in a shadow root', () => {
    expect(inUse('<input value="as sent"><textarea>as sent</textarea><select><option selected>a<option>b</select>')).toBe(false)
    expect(inUse('<input>', (d) => { d.querySelector('input')!.value = 'typed' })).toBe(true)
    expect(inUse('<textarea></textarea>', (d) => { d.querySelector('textarea')!.value = 'typed' })).toBe(true)
    expect(inUse('<input type=checkbox>', (d) => { d.querySelector('input')!.checked = true })).toBe(true)
    expect(inUse('<select><option selected>a<option>b</select>', (d) => { d.querySelector('select')!.selectedIndex = 1 })).toBe(true)
    expect(inUse('<div id=h></div>', (d) => {
      const root = d.querySelector('#h')!.attachShadow({ mode: 'open' })
      root.innerHTML = '<input>'
      root.querySelector('input')!.value = 'typed'
    })).toBe(true)
  })
  it('does not count hidden fields, buttons and read-only fields', () => {
    expect(inUse('<input type=hidden><input type=submit><input readonly>', (d) => {
      for (const el of d.querySelectorAll('input')) el.value = 'set by the page'
    })).toBe(false)
  })
})

describe('memory of the processes', () => {
  it('adds up ps lines of our processes only', () => {
    expect(parsePsMemory('  10  102400\n  11  51200\n  99  999999\n', new Set([10, 11]))).toBe(150)
  })
  it('reads tasklist whatever the digit grouping of the system language is', () => {
    const text = '"chrome.exe","10","Console","1","102.400 K"\r\n"chrome.exe","11","Console","1","51 200 K"\r\n"other.exe","99","Console","1","9,999,999 K"\r\n'
    expect(parseTasklistMemory(text, new Set([10, 11]))).toBe(150)
  })
})

describe('what the agent is told', () => {
  const tab = { ...page('a'), reason: 'idle' as const, at: 0 }
  it('names the address and the reason once, and says that nothing was done', () => {
    const closed = new ClosedTabs()
    closed.add(tab)
    expect(closed.take('other')).toBeUndefined()
    const message = closedTabMessage(closed.take('a')!, { tabIdleMin: 30, memoryLimitMb: 0 })
    expect(message).toContain('https://example.org/a')
    expect(message).toContain('30 minutes')
    expect(classifyEgoFailure('ego_click', message)).toMatchObject({ code: 'TAB_CLOSED', actionSent: false, retry: 'reobserve' })
    expect(closed.take('a')).toBeUndefined()
  })
  it('stays TAB_CLOSED when the title of the page contains other error words', () => {
    const message = closedTabMessage({ ...tab, title: 'Request timed out, user is controlling', reason: 'memory' }, { tabIdleMin: 0, memoryLimitMb: 900 })
    expect(classifyEgoFailure('ego_fill', message).code).toBe('TAB_CLOSED')
    expect(message).toContain('900 MB')
  })
})

describe('settings', () => {
  const saved = { ...process.env }
  beforeEach(() => { delete process.env.EGO_LINUX_SPACE_IDLE_MIN })
  afterEach(() => { process.env = { ...saved } })
  it('are off by default and checked', () => {
    expect(resolveConfig({})).toMatchObject({ tabIdleMin: 0, memoryLimitMb: 0, elementTimeoutSec: 10 })
    expect(resolveConfig({ tabIdleMin: 45, memoryLimitMb: 2048, elementTimeoutSec: 3 })).toMatchObject({ tabIdleMin: 45, memoryLimitMb: 2048, elementTimeoutSec: 3 })
    expect(resolveConfig({ tabIdleMin: -1, memoryLimitMb: 1e9, elementTimeoutSec: 0 })).toMatchObject({ tabIdleMin: 0, memoryLimitMb: 0, elementTimeoutSec: 10 })
  })
  it('replace the sweep of the runtime, which closes whole task spaces unseen, only where the keeper works', () => {
    const sweepOf = (tabIdleMin: number, baseEnv: NodeJS.ProcessEnv = {}): string | undefined =>
      resolveEgoEnv({ tabIdleMin }, { platform: 'linux', baseEnv }).EGO_LINUX_SPACE_IDLE_MIN
    expect(sweepOf(0)).toBeUndefined()
    expect(sweepOf(90)).toBe('0')
    expect(sweepOf(90, { EGO_LINUX_SPACE_IDLE_MIN: '5' })).toBe('5')
    expect(sweepOf(90, { EGO_LINUX_CDP_URL: 'ws://127.0.0.1:1/x' })).toBeUndefined()
  })
})
