/**
 * src/tab-keeper.ts: close tabs nobody uses and keep the agent browser under a
 * memory limit.
 *
 * Both are opt-in settings (`tabIdleMin`, `memoryLimitMb`, 0 = off). The host
 * runs one sweep a minute, under the same lock as the ego_* tools, so a tab can
 * never disappear in the middle of a call.
 *
 * What a sweep never closes:
 *  - a tab that is in no task space of an agent (a person opened it) or whose
 *    space is in the hands of the user,
 *  - a tab with text typed into a form, or with sound or video playing,
 *  - the last tab of the browser: closing it would end the browser, so it is
 *    sent to about:blank instead, which frees its memory just as well.
 *
 * A closed tab is never silent. The next page tool that wanted it gets
 * TAB_CLOSED with the address (see `ClosedTabs`) instead of acting on whatever
 * other tab happens to be open.
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'

export const KEEPER_INTERVAL_MS = 60_000
/** Over the memory limit even a recently used tab may go, but never one used within this window. */
export const MEMORY_MIN_IDLE_MS = 2 * 60_000
/** Over the limit with nothing left to close: stop the browser after this long without a tool call. */
export const MEMORY_STOP_IDLE_MS = 5 * 60_000
/** Close until the browser is this far below the limit, so it does not trip again at once. */
const MEMORY_TARGET = 0.9

export type CloseReason = 'idle' | 'memory'

export interface PageTarget {
  readonly targetId: string
  readonly url: string
  readonly title: string
}

export interface SpaceOfTabs {
  readonly name: string
  readonly ownership: string
  readonly targetIds: readonly string[]
}

const isBlank = (url: string): boolean => /^(about:|chrome:|chrome-extension:|chrome-untrusted:|edge:|devtools:|data:)/.test(url)

/** When each tab was last used. A tab counts as used when a tool acted on it, when it is new, and when its address changed. */
export class TabActivity {
  private readonly seen = new Map<string, { url: string; at: number }>()
  private readonly ofPerson = new Set<string>()

  /** A person opened this tab in the panel: a sweep leaves it alone. Forgotten when DSH restarts. */
  keep(targetId: string): void {
    this.ofPerson.add(targetId)
  }

  isKept(targetId: string): boolean {
    return this.ofPerson.has(targetId)
  }

  touch(targetId: string, at = Date.now()): void {
    const known = this.seen.get(targetId)
    this.seen.set(targetId, { url: known?.url ?? '', at })
  }

  observe(pages: readonly PageTarget[], at = Date.now()): void {
    const live = new Set(pages.map((page) => page.targetId))
    for (const id of [...this.seen.keys()]) if (!live.has(id)) this.seen.delete(id)
    for (const id of [...this.ofPerson]) if (!live.has(id)) this.ofPerson.delete(id)
    for (const page of pages) {
      const known = this.seen.get(page.targetId)
      if (known === undefined) this.seen.set(page.targetId, { url: page.url, at })
      else if (known.url === '') known.url = page.url
      else if (known.url !== page.url) this.seen.set(page.targetId, { url: page.url, at })
    }
  }

  lastUsed(targetId: string): number | undefined {
    return this.seen.get(targetId)?.at
  }
}

/** A tab a person opened, or of a task space a person took over. */
export function belongsToPerson(targetId: string, spaces: readonly SpaceOfTabs[], activity: TabActivity): boolean {
  return activity.isKept(targetId) || spaces.some((space) => space.ownership !== 'agent' && space.targetIds.includes(targetId))
}

/** Tabs a sweep may close, the longest unused first. */
export function selectInactiveTabs(input: {
  pages: readonly PageTarget[]
  spaces: readonly SpaceOfTabs[]
  activity: TabActivity
  now: number
  idleMs: number
}): PageTarget[] {
  const ofAgents = new Set(input.spaces.flatMap((space) => (space.ownership === 'agent' ? space.targetIds : [])))
  return input.pages
    .filter((page) => !isBlank(page.url) && ofAgents.has(page.targetId) && !belongsToPerson(page.targetId, input.spaces, input.activity))
    .map((page) => ({ page, at: input.activity.lastUsed(page.targetId) ?? input.now }))
    .filter(({ at }) => input.now - at >= input.idleMs)
    .sort((a, b) => a.at - b.at)
    .map(({ page }) => page)
}

/** True in the page when closing the tab would lose something: typed text, or sound and video that is playing. */
export const TAB_IN_USE_EXPRESSION = `(() => {
  const roots = [document]
  const typed = (el) => {
    if (el.disabled || el.readOnly) return false
    if (el.tagName === 'SELECT') return [...el.options].some((o) => o.selected !== o.defaultSelected) && [...el.options].some((o) => o.defaultSelected)
    if (el.tagName === 'INPUT') {
      const type = (el.type || 'text').toLowerCase()
      if (['hidden', 'submit', 'button', 'reset', 'image'].includes(type)) return false
      if (type === 'checkbox' || type === 'radio') return el.checked !== el.defaultChecked
      if (type === 'file') return el.files && el.files.length > 0
    }
    return el.value !== el.defaultValue
  }
  for (let i = 0; i < roots.length && i < 200; i++) {
    const root = roots[i]
    for (const el of root.querySelectorAll('input, textarea, select')) if (typed(el)) return true
    for (const el of root.querySelectorAll('[contenteditable=""], [contenteditable="true"]')) if (el.contains(document.activeElement) && (el.textContent || '').trim() !== '') return true
    for (const el of root.querySelectorAll('video, audio')) if (!el.paused && !el.ended && !el.muted) return true
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot)
    for (const frame of root.querySelectorAll('iframe')) { try { if (frame.contentDocument) roots.push(frame.contentDocument) } catch {} }
  }
  return false
})()`

// ── memory of the browser's processes ───────────────────────────────────────

const run = (file: string, args: readonly string[]): Promise<string> =>
  new Promise((resolve) => {
    execFile(file, [...args], { timeout: 8_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => resolve(error ? '' : String(stdout)))
  })

/** `ps -o pid=,rss=` lines (kilobytes) to megabytes. */
export function parsePsMemory(text: string, pids: ReadonlySet<number>): number {
  let kb = 0
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
    if (match && pids.has(Number(match[1]))) kb += Number(match[2])
  }
  return kb / 1024
}

/** `tasklist /FO CSV /NH` lines to megabytes. The digit grouping depends on the system language, so only digits count. */
export function parseTasklistMemory(text: string, pids: ReadonlySet<number>): number {
  let kb = 0
  for (const line of text.split(/\r?\n/)) {
    const cells = [...line.matchAll(/"([^"]*)"/g)].map((cell) => cell[1]!)
    if (cells.length < 5 || !pids.has(Number(cells[1]))) continue
    kb += Number(cells[4]!.replace(/\D/g, '')) || 0
  }
  return kb / 1024
}

async function linuxMemory(pid: number): Promise<number> {
  // Pss shares the pages Chrome's processes have in common; Rss would count them once per process.
  const read = (file: string): Promise<string> => readFile(`/proc/${pid}/${file}`, 'utf8').catch(() => '')
  const pss = /^Pss:\s+(\d+) kB/m.exec(await read('smaps_rollup'))
  if (pss) return Number(pss[1]) / 1024
  const rss = /^VmRSS:\s+(\d+) kB/m.exec(await read('status'))
  return rss ? Number(rss[1]) / 1024 : 0
}

/** Memory of these processes together in megabytes; 0 when it cannot be read. */
export async function measureProcessMemory(pids: readonly number[], platform: NodeJS.Platform = process.platform): Promise<number> {
  const wanted = new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))
  if (wanted.size === 0) return 0
  if (platform === 'linux') {
    const parts = await Promise.all([...wanted].map(linuxMemory))
    return parts.reduce((sum, mb) => sum + mb, 0)
  }
  if (platform === 'win32') return parseTasklistMemory(await run('tasklist', ['/FO', 'CSV', '/NH']), wanted)
  return parsePsMemory(await run('ps', ['-o', 'pid=,rss=', '-p', [...wanted].join(',')]), wanted)
}

// ── telling the agent ───────────────────────────────────────────────────────

export interface ClosedTab extends PageTarget {
  readonly reason: CloseReason
  readonly at: number
}

/** Tabs the keeper closed, until the session that used them has been told. */
export class ClosedTabs {
  private readonly closed = new Map<string, ClosedTab>()

  add(tab: ClosedTab): void {
    this.closed.set(tab.targetId, tab)
    while (this.closed.size > 200) this.closed.delete(this.closed.keys().next().value!)
  }

  /** Read and forget: the call after the notice works normally again. */
  take(targetId: string | undefined): ClosedTab | undefined {
    if (targetId === undefined) return undefined
    const tab = this.closed.get(targetId)
    if (tab !== undefined) this.closed.delete(targetId)
    return tab
  }

  get size(): number {
    return this.closed.size
  }
}

export function closedTabMessage(tab: ClosedTab, limits: { tabIdleMin: number; memoryLimitMb: number }): string {
  const why = tab.reason === 'idle'
    ? `it was not used for ${limits.tabIdleMin} minutes (setting tabIdleMin)`
    : `the browser was over its memory limit of ${limits.memoryLimitMb} MB (setting memoryLimitMb)`
  const name = tab.title.trim() === '' ? tab.url : `"${tab.title.trim().slice(0, 80)}" (${tab.url})`
  return `TAB_CLOSED: the tab this call was meant for, ${name}, was closed because ${why}. Nothing was done.`
}

// ── one sweep ───────────────────────────────────────────────────────────────

/** The browser as the keeper needs it; the real one speaks CDP, tests pass a fake. */
export interface KeeperBrowser {
  pages(): Promise<readonly PageTarget[]>
  inUse(targetId: string): Promise<boolean>
  close(targetId: string): Promise<boolean>
  blank(targetId: string): Promise<boolean>
  memoryMb(): Promise<number>
  dispose(): void
}

export interface SweepReport {
  readonly closed: readonly ClosedTab[]
  /** Memory after the sweep, 0 when no limit is set or it could not be measured. */
  readonly memoryMb: number
  /** Still over the limit although nothing more can be closed. */
  readonly overLimit: boolean
}

export async function sweepTabs(input: {
  browser: KeeperBrowser
  spaces: readonly SpaceOfTabs[]
  activity: TabActivity
  tabIdleMin: number
  memoryLimitMb: number
  now?: () => number
  settle?: () => Promise<void>
}): Promise<SweepReport> {
  const clock = input.now ?? Date.now
  const settle = input.settle ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 700)))
  const { browser, activity, spaces } = input
  const pages = await browser.pages()
  activity.observe(pages, clock())
  let open = pages.length
  const gone = new Set<string>()
  const closed: ClosedTab[] = []

  const closeOne = async (page: PageTarget, reason: CloseReason): Promise<boolean> => {
    if (gone.has(page.targetId)) return false
    // An unreadable page (crashed, busy) is treated as in use: better one tab too many than lost work.
    if (await browser.inUse(page.targetId).catch(() => true)) return false
    const done = open > 1 ? await browser.close(page.targetId) : await browser.blank(page.targetId)
    if (!done) return false
    if (open > 1) open -= 1
    gone.add(page.targetId)
    closed.push({ ...page, reason, at: clock() })
    return true
  }

  if (input.tabIdleMin > 0) {
    for (const page of selectInactiveTabs({ pages, spaces, activity, now: clock(), idleMs: input.tabIdleMin * 60_000 })) await closeOne(page, 'idle')
  }

  let memoryMb = 0
  if (input.memoryLimitMb > 0) {
    if (closed.length > 0) await settle()
    memoryMb = await browser.memoryMb()
    if (memoryMb > input.memoryLimitMb) {
      for (const page of selectInactiveTabs({ pages, spaces, activity, now: clock(), idleMs: MEMORY_MIN_IDLE_MS })) {
        if (!(await closeOne(page, 'memory'))) continue
        await settle()
        memoryMb = await browser.memoryMb()
        if (memoryMb <= input.memoryLimitMb * MEMORY_TARGET) break
      }
    }
  }
  return { closed, memoryMb: Math.round(memoryMb), overLimit: input.memoryLimitMb > 0 && memoryMb > input.memoryLimitMb }
}

// ── the real browser over CDP ───────────────────────────────────────────────

interface CdpLike {
  call(method: string, params?: unknown, sessionId?: string, timeoutMs?: number): Promise<unknown>
}

export function createCdpKeeperBrowser(cdp: CdpLike, dispose: () => void, measure = measureProcessMemory): KeeperBrowser {
  const withPage = async <T>(targetId: string, run: (sessionId: string) => Promise<T>): Promise<T> => {
    const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true }, undefined, 3_000) as { sessionId: string }
    try {
      return await run(sessionId)
    } finally {
      void cdp.call('Target.detachFromTarget', { sessionId }, undefined, 3_000).catch(() => {})
    }
  }
  return {
    async pages() {
      const { targetInfos = [] } = await cdp.call('Target.getTargets', {}) as { targetInfos?: Array<{ targetId: string; type: string; url?: string; title?: string }> }
      return targetInfos.filter((info) => info.type === 'page').map((info) => ({ targetId: info.targetId, url: info.url ?? '', title: info.title ?? '' }))
    },
    inUse: (targetId) => withPage(targetId, async (sessionId) => {
      const reply = await cdp.call('Runtime.evaluate', { expression: TAB_IN_USE_EXPRESSION, returnByValue: true }, sessionId, 3_000) as { result?: { value?: unknown } }
      return reply.result?.value !== false
    }),
    async close(targetId) {
      const reply = await cdp.call('Target.closeTarget', { targetId }) as { success?: boolean }
      return reply.success !== false
    },
    blank: (targetId) => withPage(targetId, async (sessionId) => {
      await cdp.call('Page.navigate', { url: 'about:blank' }, sessionId)
      return true
    }),
    async memoryMb() {
      const { processInfo = [] } = await cdp.call('SystemInfo.getProcessInfo', {}) as { processInfo?: Array<{ id: number }> }
      return measure(processInfo.map((info) => info.id))
    },
    dispose,
  }
}
