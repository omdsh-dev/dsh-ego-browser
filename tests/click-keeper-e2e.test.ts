/**
 * The registered tools against a real browser: does a click arrive, is a click
 * that cannot arrive refused, how fast is a missing element reported, and what
 * does the tab keeper do to real tabs.
 *
 * Runs in a home folder of its own (state, profile), so the agent browser of the
 * machine is never touched. Skipped without a browser, and on Linux without a
 * display unless EGO_LINUX_HEADLESS=1.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MEMORY_STOP_IDLE_MS } from '../src/tab-keeper.ts'
import type { EgoContext, SpawnSpec, ToolExec } from '../src/types.ts'

vi.mock('../src/ffmpeg-installation.ts', () => ({
  getSharedFfmpegInstallationManager: () => ({ check: async () => ({}) }),
}))

const browserPath = [
  process.env.EGO_LINUX_CHROME ?? '',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  `${process.env.ProgramFiles ?? 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`,
].find((path) => path !== '' && existsSync(path))
const usable = browserPath !== undefined
  && !(process.platform === 'linux' && (process.env.DISPLAY ?? '').trim() === '' && process.env.EGO_LINUX_HEADLESS !== '1')

const PAGE = `<!doctype html><title>Shop</title><style>
  body { margin: 0; font: 16px sans-serif } button, a, label { display: inline-block; margin: 8px; padding: 8px 16px }
  #cookie { position: fixed; left: 0; top: 200px; width: 100%; height: 120px; background: #eee; z-index: 9 }
  #under { position: absolute; left: 20px; top: 230px } #half { position: absolute; left: 20px; top: 300px; height: 60px }
  #late-layer { position: absolute; left: 0; top: 420px; width: 100%; height: 90px; background: #ddd; z-index: 5 }
  #late { position: absolute; left: 20px; top: 440px } #closed { display: none }
  #tick { position: absolute; opacity: 0 } #tick + span { display: inline-block; width: 30px; height: 30px; background: #99f }
  #card { position: relative; width: 300px; height: 60px } #far { margin-top: 1800px }
</style>
<button id="ok" onclick="hit('ok')">Order</button> <button id="off" disabled onclick="hit('off')">Send</button>
<button id="closed" onclick="hit('closed')">In a closed menu</button>
<label id="box"><input id="tick" type="checkbox" onchange="hit('tick')"><span></span> I agree</label>
<button id="icon" onclick="hit('icon')"><span id="glyph" style="pointer-events:none">+</span></button>
<button id="under" onclick="hit('under')">Under the banner</button> <button id="half" onclick="hit('half')">Half under the banner</button>
<button id="late" onclick="hit('late')">Under a loading layer</button><div id="late-layer">Loading</div>
<div id="cookie" class="banner big">We use cookies <button id="accept" onclick="document.querySelector('#cookie').remove()">Accept all</button></div>
<x-item id="host"></x-item><iframe id="frame" style="position:absolute;top:560px;left:20px;width:300px;height:80px" srcdoc="<button id='in' onclick='parent.hit(&quot;frame&quot;)'>In a frame</button>"></iframe>
<button id="far" onclick="hit('far')">Far down</button><p id="out">-</p><input id="q">
<script>
  function hit(name) { const out = document.querySelector('#out'); out.textContent = out.textContent + name + ' ' }
  customElements.define('x-item', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<button id="deep">Deep</button>'; this.shadowRoot.querySelector('button').onclick = () => hit('deep') } })
  function lift() { setTimeout(() => document.querySelector('#late-layer').remove(), 900) }
</script>`

type Tool = { name: string; execute(args: Record<string, unknown>, exec: ToolExec): Promise<Record<string, unknown>> }

describe.skipIf(!usable)('real browser', () => {
  const home = mkdtempSync(join(tmpdir(), 'ego-e2e-'))
  const saved = { ...process.env }
  const tools = new Map<string, Tool>()
  const config: Record<string, unknown> = { chromePath: browserPath, headless: true, elementTimeoutSec: 2, tabIdleMin: 0, memoryLimitMb: 0, language: 'en', residentExecutor: true, sessionScopedSpaces: false, disableFrameRelay: true }
  const cleanup: Array<() => void> = []
  let server: Server
  let origin = ''
  let sweep: () => void = () => {}

  const call = (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
    tools.get(name)!.execute(args, { signal: new AbortController().signal, callId: 'e2e', name, arguments: args } as ToolExec)
  const out = async (): Promise<string> => String((await call('ego_read_element', { selector: '#out' })).value ?? '')
  const clicked = async (args: Record<string, unknown>): Promise<Record<string, unknown> & { landed: string }> => {
    const before = await out()
    const result = await call('ego_click', args)
    return { ...result, landed: (await out()).slice(before.length).trim() }
  }
  const runSweep = async (settings: Record<string, unknown>): Promise<Record<string, unknown>> => {
    Object.assign(config, settings)
    sweep()
    // The sweep holds the tool lock, so the next tool call answers after it.
    const status = await call('ego_status')
    return status.limits as Record<string, unknown>
  }

  beforeAll(async () => {
    process.env = {
      ...saved, HOME: home, USERPROFILE: home, XDG_STATE_HOME: join(home, 'state'), XDG_DATA_HOME: join(home, 'data'),
      EGO_LINUX_HEADLESS: '1', EGO_LINUX_PROFILE: join(home, 'profile'), ...(process.platform === 'win32' ? { LOCALAPPDATA: home } : {}),
    }
    server = createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE) })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const { apply } = await import('../src/index.ts')
    const subprocess = {
      spawn(spec: SpawnSpec) {
        const child = spawn(spec.argv[0]!, spec.argv.slice(1), { cwd: spec.cwd, env: spec.env, stdio: 'pipe' })
        const text = { stdout: '', stderr: '' }
        child.stdout.on('data', (chunk) => { text.stdout += String(chunk) })
        child.stderr.on('data', (chunk) => { text.stderr += String(chunk) })
        child.stdin.end(spec.stdio.stdin.data)
        const reader = (key: 'stdout' | 'stderr') => ({ readFrom: (from: number) => ({ text: text[key].slice(from), nextOffset: text[key].length, lossy: false }) })
        return { done: new Promise((resolve) => child.on('close', (exitCode, signal) => resolve({ exitCode, signal }))), collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
      },
    }
    const ctx = {
      tools: { register: (tool: Tool) => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
      subprocess,
      config,
      get: () => undefined,
      inject: (names: readonly string[], fn: (ctx: unknown) => void) => { if (names[0] === 'settings') fn({ settings: {}, effect: () => {} }) },
      effect: (factory: () => unknown, label?: string) => {
        if (label === 'ego-browser: tab keeper') {
          const real = globalThis.setInterval
          globalThis.setInterval = ((fn: () => void) => { sweep = fn; return real(() => {}, 1e9) }) as unknown as typeof setInterval
          try { cleanup.push(factory() as () => void) } finally { globalThis.setInterval = real }
        } else if (label === 'ego-browser: resident executor') cleanup.push(factory() as () => void)
      },
    }
    apply(ctx as unknown as EgoContext, config)
    expect((await call('ego_navigate', { url: origin })).ok).not.toBe(false)
  }, 60_000)

  afterAll(async () => {
    for (const stop of cleanup) stop()
    const cli = join(import.meta.dirname, '../runtime/ego-linux/bin/ego-browser.mjs')
    await new Promise<void>((resolve) => { spawn(process.execPath, [cli, '--stop'], { env: process.env, stdio: 'ignore' }).on('close', () => resolve()) })
    server.close()
    process.env = saved
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }, 30_000)

  it('clicks what can be clicked: plain, inside an icon button, styled checkbox, shadow root, far down', async () => {
    expect(await clicked({ selector: '#ok' })).toMatchObject({ ok: true, landed: 'ok' })
    expect((await clicked({ selector: '#glyph' })).landed).toBe('icon')
    expect((await clicked({ selector: '#tick' })).landed).toBe('tick')
    expect((await clicked({ selector: '#far' })).landed).toBe('far')
    expect((await clicked({ selector: '#ok', double: true })).landed).toBe('ok ok')
  }, 30_000)

  it('clicks the free part of a button that is half covered, and waits for a loading layer to go', async () => {
    expect((await clicked({ selector: '#half' })).landed).toBe('half')
    await call('ego_js', { expression: 'lift()' })
    expect((await clicked({ selector: '#late' })).landed).toBe('late')
  }, 30_000)

  it('refuses a click that would not arrive and says what is in the way', async () => {
    const covered = await clicked({ selector: '#under' })
    expect(covered).toMatchObject({ ok: false, code: 'NOT_CLICKABLE', actionSent: false, landed: '' })
    expect(String(covered.error)).toContain('<button#under> "Under the banner" is covered by <div#cookie.banner.big> "We use cookies')
    expect(await clicked({ selector: '#off' })).toMatchObject({ code: 'NOT_CLICKABLE', landed: '' })
    expect(String((await clicked({ selector: '#closed' })).error)).toMatch(/not visible/)
    expect((await clicked({ selector: '#under', holdMs: 20 })).code).toBe('NOT_CLICKABLE')
    expect((await clicked({ selector: '#under', force: true })).ok).toBe(true)
    expect((await clicked({ selector: '#accept' })).ok).toBe(true)
    expect((await clicked({ selector: '#under' })).landed).toBe('under')
  }, 60_000)

  it('clicks by the ref of a snapshot, also inside a frame', async () => {
    const tree = String((await call('ego_snapshot')).snapshot ?? JSON.stringify(await call('ego_snapshot')))
    const line = tree.split(/\\n|\n/).find((text) => text.includes('In a frame')) ?? ''
    const ref = /ref=(\w+)/.exec(line)?.[1]
    expect(ref, line).toBeTruthy()
    expect((await clicked({ selector: `ref=${ref}` })).landed).toBe('frame')
  }, 30_000)

  it('reports a missing element after the set time, not after ten seconds', async () => {
    for (const [tool, args] of [['ego_click', {}], ['ego_fill', { text: 'x' }], ['ego_read_element', {}]] as const) {
      const start = Date.now()
      const result = await call(tool, { selector: '#nothere', ...args })
      expect(result, tool).toMatchObject({ ok: false, code: 'LOCATOR_NOT_FOUND' })
      expect(Date.now() - start, tool).toBeLessThan(4_500)
    }
  }, 30_000)

  it('closes an unused tab, keeps the one with typed text, and tells the agent once', async () => {
    const first = (await call('ego_tabs', { action: 'list' })).tabs as Array<{ targetId: string; url: string }>
    const typed = first.find((tab) => tab.url.startsWith(origin))!.targetId
    await call('ego_fill', { selector: '#q', text: 'half an order' })
    await call('ego_tabs', { action: 'open', url: `${origin}/second` })
    expect(String((await call('ego_page_info')).url ?? JSON.stringify(await call('ego_page_info')))).toContain('/second')
    await runSweep({ tabIdleMin: 0.01 }) // first sight of the tabs
    await new Promise((resolve) => setTimeout(resolve, 900))
    expect(await runSweep({ tabIdleMin: 0.01 })).toMatchObject({ closedTabs: 1 })
    const told = await call('ego_click', { selector: '#ok' })
    expect(told).toMatchObject({ ok: false, code: 'TAB_CLOSED', actionSent: false })
    expect(String(told.error)).toContain('/second')
    const left = (await call('ego_tabs', { action: 'list' })).tabs as Array<{ targetId: string; url: string }>
    expect(left.map((tab) => tab.targetId)).toContain(typed)
    expect(left.some((tab) => tab.url.endsWith('/second'))).toBe(false)
  }, 40_000)

  it('keeps typed text of a conversation that is not the current one, and restarts one that lost its only tab', async () => {
    await call('ego_page_info')
    const other = { space: 'second-chat' }
    await call('ego_navigate', { url: `${origin}/other`, ...other })
    await runSweep({ tabIdleMin: 0.01 })
    await new Promise((resolve) => setTimeout(resolve, 900))
    // Any call makes the runtime tidy up its spaces; the first one is idle past the limit now.
    await call('ego_page_info', other)
    await runSweep({ tabIdleMin: 0.01 })
    expect((await call('ego_read_element', { selector: '#q', what: 'value', space: 'dsh-agent' })).value).toBe('half an order')
    await new Promise((resolve) => setTimeout(resolve, 900))
    await runSweep({ tabIdleMin: 0.01 })
    expect(await call('ego_click', { selector: '#ok', ...other })).toMatchObject({ ok: false, code: 'TAB_CLOSED' })
    expect((await call('ego_navigate', { url: `${origin}/again`, ...other })).ok).not.toBe(false)
    expect(await call('ego_click', { selector: '#ok', ...other })).toMatchObject({ ok: true })
    expect((await call('ego_read_element', { selector: '#q', what: 'value', space: 'dsh-agent' })).value).toBe('half an order')
  }, 40_000)

  it('measures the memory and leaves used tabs alone even over the limit', async () => {
    Object.assign(config, { tabIdleMin: 0 })
    await call('ego_page_info')
    const limits = await runSweep({ memoryLimitMb: 1 })
    expect(limits.memoryMb).toBeGreaterThan(50)
    expect(limits.overLimit).toBe(true)
    expect(((await call('ego_tabs', { action: 'list' })).tabs as unknown[]).length).toBeGreaterThan(0)
  }, 30_000)

  it('stops a browser that stays over the limit once nobody uses it, but not while a text is typed', async () => {
    const real = Date.now.bind(Date)
    const later = async (): Promise<void> => {
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + MEMORY_STOP_IDLE_MS + 1_000)
      try { await runSweep({ memoryLimitMb: 1 }) } finally { clock.mockRestore() }
    }
    await later()
    expect((await call('ego_read_element', { selector: '#q', what: 'value' })).value).toBe('half an order')
    await call('ego_fill', { selector: '#q', text: '' })
    await later()
    // The ticked box of an earlier test is input as well.
    expect((await call('ego_read_element', { selector: '#q', what: 'count' })).value).toBe(1)
    await call('ego_check', { selector: '#tick', checked: false })
    await later()
    expect(await call('ego_click', { selector: '#ok' })).toMatchObject({ ok: false, code: 'TAB_CLOSED' })
    Object.assign(config, { memoryLimitMb: 0 })
    expect((await call('ego_navigate', { url: origin })).ok).not.toBe(false)
    expect((await clicked({ selector: '#ok' })).landed).toBe('ok')
  }, 60_000)
})
