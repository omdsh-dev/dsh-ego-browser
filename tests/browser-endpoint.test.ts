import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  discoverDevToolsActivePort,
  parseDevToolsActivePortFile,
  resolveBrowserEndpoint,
  resolveEgoProfileDir,
} from '../src/worker/browser-endpoint.ts'
import { readBrowserState, readBrowserStateWithFallback, resetBrowserStateFallbackCache } from '../src/worker-client.ts'
import { initCastServer } from '../src/cast-server.ts'
import { resolveConfig } from '../src/config.ts'

// #123: Chrome ran but browser.json was gone, so the worker never attached and
// the panel stayed blank. Each case rebuilds that state in temp dirs with a
// stand-in DevTools endpoint on 127.0.0.1: no real browser, no other network.

const ID_A = '/devtools/browser/0b3c6a52-6f1e-4b8e-9d3a-2f1c9e7a5d10'
const ID_B = '/devtools/browser/7d4e2f19-3c8a-4b61-a0f5-9e2d1c6b8a37'

interface FakeDevTools { port: number; hits: number; setBrowserPath(path: string): void; close(): Promise<void> }

/** Answers /json/version the way Chrome does, as the browser `browserPath`. */
async function startFakeDevTools(browserPath: string): Promise<FakeDevTools> {
  let hits = 0
  const server = createServer((req, res) => {
    hits += 1
    if (req.url !== '/json/version') { res.writeHead(404).end(); return }
    const { port } = server.address() as AddressInfo
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ Browser: 'HeadlessChrome/131.0.0.0', 'Protocol-Version': '1.3', webSocketDebuggerUrl: `ws://127.0.0.1:${port}${browserPath}` }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    get hits() { return hits },
    setBrowserPath(path) { browserPath = path },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}

/** A loopback port nobody listens on: what a crashed browser leaves behind. */
async function deadPort(): Promise<number> {
  const gone = await startFakeDevTools(ID_A)
  await gone.close()
  return gone.port
}

let root: string
let stateDir: string
let profileDir: string
const servers: FakeDevTools[] = []

async function devtools(browserPath: string): Promise<FakeDevTools> {
  const server = await startFakeDevTools(browserPath)
  servers.push(server)
  return server
}

async function writePortFile(dir: string, text: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'DevToolsActivePort'), text)
}

const stateFile = (): string => join(stateDir, 'browser.json')

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ego-devtools-port-'))
  stateDir = join(root, 'state')
  profileDir = join(root, 'profile')
  await mkdir(stateDir)
  await mkdir(profileDir)
  // The host helpers read the environment: keep them off this machine's real
  // state dir and profile, which may hold a live agent browser.
  vi.stubEnv('EGO_LINUX_STATE_DIR', stateDir)
  vi.stubEnv('EGO_LINUX_PROFILE', profileDir)
  vi.stubEnv('EGO_CAST_CDP_URL', undefined)
  vi.stubEnv('EGO_LINUX_CDP_URL', undefined)
  // The fallback-probe TTL cache is module-scoped; it must not outlive a test.
  resetBrowserStateFallbackCache()
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await Promise.all(servers.splice(0).map((server) => server.close()))
  await rm(root, { recursive: true, force: true })
})

describe('DevToolsActivePort parsing', () => {
  it('turns port + browser path into the browser WebSocket URL', () => {
    expect(parseDevToolsActivePortFile(`9222\n${ID_A}`)).toEqual({ port: 9222, browserPath: ID_A, wsUrl: `ws://127.0.0.1:9222${ID_A}` })
    // Windows line endings and a trailing newline are tolerated.
    expect(parseDevToolsActivePortFile(`61234\r\n${ID_A}\r\n`)?.wsUrl).toBe(`ws://127.0.0.1:61234${ID_A}`)
  })

  it('rejects empty, one-line and garbage files', () => {
    const rejected = [
      '', '\n', '9222', '9222\n', `\n${ID_A}`,
      `abc\n${ID_A}`, `0\n${ID_A}`, `65536\n${ID_A}`, `-1\n${ID_A}`, `92.5\n${ID_A}`, `9222 1\n${ID_A}`,
      '9222\n/json/version', '9222\n/devtools/page/abc', '9222\n/devtools/browser/', `9222\nws://127.0.0.1:9222${ID_A}`,
      '\u0000\u0001\u0002', '{"port":9222}',
    ]
    for (const text of rejected) expect(parseDevToolsActivePortFile(text), JSON.stringify(text)).toBeNull()
    expect(parseDevToolsActivePortFile(undefined)).toBeNull()
    expect(parseDevToolsActivePortFile(null)).toBeNull()
  })
})

describe('DevToolsActivePort discovery', () => {
  it('returns the endpoint when the recorded browser answers on the recorded port', async () => {
    const chrome = await devtools(ID_A)
    await writePortFile(profileDir, `${chrome.port}\n${ID_A}`)
    expect(await discoverDevToolsActivePort(profileDir)).toEqual({ port: chrome.port, wsUrl: `ws://127.0.0.1:${chrome.port}${ID_A}` })
  })

  it('rejects a stale file whose port has no listener', async () => {
    await writePortFile(profileDir, `${await deadPort()}\n${ID_A}`)
    expect(await discoverDevToolsActivePort(profileDir)).toBeNull()
  })

  it('rejects a stale file whose port now belongs to a different browser', async () => {
    const other = await devtools(ID_B)
    await writePortFile(profileDir, `${other.port}\n${ID_A}`)
    expect(await discoverDevToolsActivePort(profileDir)).toBeNull()
  })

  it('returns null without a port file or without a profile', async () => {
    expect(await discoverDevToolsActivePort(profileDir)).toBeNull()
    expect(await discoverDevToolsActivePort(join(root, 'missing-profile'))).toBeNull()
  })
})

describe('worker discovery order', () => {
  it('keeps a valid browser.json ahead of DevToolsActivePort', async () => {
    const recorded = await devtools(ID_A)
    const other = await devtools(ID_B)
    await writeFile(stateFile(), JSON.stringify({ port: recorded.port, pid: 4242 }))
    await writePortFile(profileDir, `${other.port}\n${ID_B}`)
    expect(await resolveBrowserEndpoint({ stateFile: stateFile(), profileDir, env: {} }))
      .toEqual({ wsUrl: `ws://127.0.0.1:${recorded.port}${ID_A}`, port: recorded.port, source: 'state-file' })
  })

  it('falls back to DevToolsActivePort when browser.json is missing, unparseable or dead', async () => {
    const chrome = await devtools(ID_A)
    await writePortFile(profileDir, `${chrome.port}\n${ID_A}`)
    const expected = { wsUrl: `ws://127.0.0.1:${chrome.port}${ID_A}`, port: chrome.port, source: 'devtools-active-port' }
    expect(await resolveBrowserEndpoint({ stateFile: stateFile(), profileDir, env: {} })).toEqual(expected)
    await writeFile(stateFile(), '{"port": 92')
    expect(await resolveBrowserEndpoint({ stateFile: stateFile(), profileDir, env: {} })).toEqual(expected)
    await writeFile(stateFile(), JSON.stringify({ port: await deadPort(), pid: 4242 }))
    expect(await resolveBrowserEndpoint({ stateFile: stateFile(), profileDir, env: {} })).toEqual(expected)
  })

  it('still lets EGO_LINUX_CDP_URL win over both records', async () => {
    const recorded = await devtools(ID_A)
    const other = await devtools(ID_B)
    await writeFile(stateFile(), JSON.stringify({ port: recorded.port }))
    await writePortFile(profileDir, `${other.port}\n${ID_B}`)
    const override = 'ws://127.0.0.1:9/devtools/browser/override'
    expect(await resolveBrowserEndpoint({ stateFile: stateFile(), profileDir, env: { EGO_LINUX_CDP_URL: override } }))
      .toEqual({ wsUrl: override, port: null, source: 'env' })
  })

  it.each(['http://127.0.0.1:', '127.0.0.1:'])('re-resolves an explicit browser at %s after its id changes', async (base) => {
    const external = await devtools(ID_A)
    const agent = await devtools(ID_B)
    await writeFile(stateFile(), JSON.stringify({ port: agent.port }))
    const options = { stateFile: stateFile(), profileDir, env: { EGO_LINUX_CDP_URL: ` ${base}${external.port}/ ` } }
    expect(await resolveBrowserEndpoint(options)).toEqual({ wsUrl: `ws://127.0.0.1:${external.port}${ID_A}`, port: null, source: 'env' })
    external.setBrowserPath(ID_B)
    expect(await resolveBrowserEndpoint(options)).toEqual({ wsUrl: `ws://127.0.0.1:${external.port}${ID_B}`, port: null, source: 'env' })
    expect(external.hits).toBe(2)
    expect(agent.hits).toBe(0)
  })

  it('never falls back to a live agent browser when the explicit target is down', async () => {
    const agent = await devtools(ID_A)
    await writeFile(stateFile(), JSON.stringify({ port: agent.port }))
    await writePortFile(profileDir, `${agent.port}\n${ID_A}`)
    expect(await resolveBrowserEndpoint({ stateFile: stateFile(), profileDir, env: { EGO_LINUX_CDP_URL: `http://127.0.0.1:${await deadPort()}` } })).toBeNull()
    expect(agent.hits).toBe(0)
  })

  it('treats a blank override as absent', async () => {
    const agent = await devtools(ID_A)
    await writeFile(stateFile(), JSON.stringify({ port: agent.port }))
    expect(await resolveBrowserEndpoint({ stateFile: stateFile(), profileDir, env: { EGO_LINUX_CDP_URL: '  ' } }))
      .toEqual({ wsUrl: `ws://127.0.0.1:${agent.port}${ID_A}`, port: agent.port, source: 'state-file' })
  })

  it('finds nothing when neither record names a live browser', async () => {
    expect(await resolveBrowserEndpoint({ stateFile: stateFile(), profileDir, env: {} })).toBeNull()
    await writePortFile(profileDir, `${await deadPort()}\n${ID_A}`)
    expect(await resolveBrowserEndpoint({ stateFile: stateFile(), profileDir, env: {} })).toBeNull()
  })

  it('honours EGO_LINUX_PROFILE pointing at a non-default profile dir', async () => {
    const custom = join(root, 'elsewhere', 'agent-profile')
    const chrome = await devtools(ID_A)
    await writePortFile(custom, `${chrome.port}\n${ID_A}`)
    // No profileDir: the worker's default comes from the environment.
    expect(await resolveBrowserEndpoint({ stateFile: stateFile(), env: { EGO_LINUX_PROFILE: custom } }))
      .toEqual({ wsUrl: `ws://127.0.0.1:${chrome.port}${ID_A}`, port: chrome.port, source: 'devtools-active-port' })
    // The default location under the same data home is not consulted.
    const dataHome = join(root, 'data')
    await writePortFile(join(dataHome, 'ego-lite-linux', 'profile'), `${chrome.port}\n${ID_A}`)
    expect(await resolveBrowserEndpoint({ stateFile: stateFile(), env: { EGO_LINUX_PROFILE: join(root, 'empty'), LOCALAPPDATA: dataHome, XDG_DATA_HOME: dataHome } })).toBeNull()
  })
})

describe('profile dir resolution', () => {
  it('follows runtime/ego-linux/src/paths.mjs on both platform families', () => {
    const home = join(root, 'home')
    expect(resolveEgoProfileDir({ LOCALAPPDATA: join(root, 'Local') }, 'win32', home)).toBe(join(root, 'Local', 'ego-lite-linux', 'profile'))
    expect(resolveEgoProfileDir({}, 'win32', home)).toBe(join(home, 'AppData', 'Local', 'ego-lite-linux', 'profile'))
    expect(resolveEgoProfileDir({ XDG_DATA_HOME: join(root, 'data') }, 'linux', home)).toBe(join(root, 'data', 'ego-lite-linux', 'profile'))
    expect(resolveEgoProfileDir({}, 'darwin', home)).toBe(join(home, '.local', 'share', 'ego-lite-linux', 'profile'))
    // The profile is data, not state: EGO_LINUX_STATE_DIR does not move it.
    expect(resolveEgoProfileDir({ EGO_LINUX_STATE_DIR: stateDir, XDG_DATA_HOME: join(root, 'data') }, 'linux', home)).toBe(join(root, 'data', 'ego-lite-linux', 'profile'))
  })

  it('lets EGO_LINUX_PROFILE point anywhere', () => {
    const custom = join(root, 'anywhere')
    expect(resolveEgoProfileDir({ EGO_LINUX_PROFILE: custom, LOCALAPPDATA: join(root, 'Local') }, 'win32')).toBe(custom)
    expect(resolveEgoProfileDir({ EGO_LINUX_PROFILE: custom, XDG_DATA_HOME: join(root, 'data') }, 'linux')).toBe(custom)
  })

  it('matches the vendored runtime PROFILE_DIR in this environment', async () => {
    vi.stubEnv('EGO_LINUX_PROFILE', '')
    vi.resetModules()
    // @ts-ignore — runtime .mjs is excluded from tsconfig
    const runtime = await import('../runtime/ego-linux/src/paths.mjs') as { PROFILE_DIR: string }
    expect(resolveEgoProfileDir()).toBe(runtime.PROFILE_DIR)
  })
})

describe('host browser state with the DevToolsActivePort fallback', () => {
  it('reports running when only DevToolsActivePort names a live browser', async () => {
    const chrome = await devtools(ID_A)
    await writePortFile(profileDir, `${chrome.port}\n${ID_A}`)
    // The state file alone still says "not running": that was the bug.
    expect(await readBrowserState()).toEqual({ running: false })
    expect(await readBrowserStateWithFallback()).toEqual({ running: true, source: 'devtools-active-port' })
  })

  it('reports not running when neither record names a live browser', async () => {
    expect(await readBrowserStateWithFallback()).toEqual({ running: false })
    await writePortFile(profileDir, `${await deadPort()}\n${ID_A}`)
    expect(await readBrowserStateWithFallback()).toEqual({ running: false })
    await writeFile(stateFile(), JSON.stringify({ pid: -1, headless: true }))
    expect(await readBrowserStateWithFallback()).toEqual({ running: false, headless: true })
  })

  it('keeps browser.json first and drops a dead state file\'s headless flag on fallback', async () => {
    await writeFile(stateFile(), JSON.stringify({ pid: process.pid, headless: true }))
    expect(await readBrowserStateWithFallback()).toEqual({ running: true, headless: true, source: 'state-file' })
    const chrome = await devtools(ID_A)
    await writePortFile(profileDir, `${chrome.port}\n${ID_A}`)
    await writeFile(stateFile(), JSON.stringify({ pid: -1, headless: false }))
    expect(await readBrowserStateWithFallback()).toEqual({ running: true, source: 'devtools-active-port' })
  })

  it('caches the fallback probe: two calls inside the TTL probe once', async () => {
    const chrome = await devtools(ID_A)
    await writePortFile(profileDir, `${chrome.port}\n${ID_A}`)
    resetBrowserStateFallbackCache(60_000)
    expect(await readBrowserStateWithFallback()).toEqual({ running: true, source: 'devtools-active-port' })
    expect(await readBrowserStateWithFallback()).toEqual({ running: true, source: 'devtools-active-port' })
    expect(chrome.hits).toBe(1)
  })

  it('re-probes after the TTL expires', async () => {
    const chrome = await devtools(ID_A)
    await writePortFile(profileDir, `${chrome.port}\n${ID_A}`)
    resetBrowserStateFallbackCache(0) // every call sees an already-expired entry
    expect(await readBrowserStateWithFallback()).toEqual({ running: true, source: 'devtools-active-port' })
    expect(await readBrowserStateWithFallback()).toEqual({ running: true, source: 'devtools-active-port' })
    expect(chrome.hits).toBe(2)
  })

  it('a valid browser.json never consults the cache', async () => {
    await writeFile(stateFile(), JSON.stringify({ pid: process.pid, headless: true }))
    expect(await readBrowserStateWithFallback()).toEqual({ running: true, headless: true, source: 'state-file' })
    // The short-circuit must not have written to the cache: once the file goes
    // dead, the very next call probes afresh instead of replaying a stale hit.
    await writeFile(stateFile(), JSON.stringify({ pid: -1 }))
    const chrome = await devtools(ID_A)
    await writePortFile(profileDir, `${chrome.port}\n${ID_A}`)
    expect(await readBrowserStateWithFallback()).toEqual({ running: true, source: 'devtools-active-port' })
    expect(chrome.hits).toBe(1)
  })

  it('only reads: no browser.json and no pid are made up', async () => {
    const chrome = await devtools(ID_A)
    const portFile = `${chrome.port}\n${ID_A}`
    await writePortFile(profileDir, portFile)
    const state = await readBrowserStateWithFallback()
    expect(state).not.toHaveProperty('pid')
    expect(await resolveBrowserEndpoint({ stateFile: stateFile(), profileDir, env: {} })).not.toHaveProperty('pid')
    expect(existsSync(stateFile())).toBe(false)
    expect(await readdir(stateDir)).toEqual([])
    expect(await readdir(profileDir)).toEqual(['DevToolsActivePort'])
    expect(await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8')).toBe(portFile)
  })
})

describe('cast routes with no browser.json (#123)', () => {
  /** Mount the real routes; the worker spawn is a spy, so reaching it is observable. */
  function mountRoutes(disableFrameRelay = false) {
    const routes = new Map<string, (req: unknown, res: unknown) => unknown>()
    const spawn = vi.fn((_spec: { env?: NodeJS.ProcessEnv }) => { throw new Error('worker spawn is stubbed in this test') })
    const server = {
      register(route: { path: string; handler: (req: unknown, res: unknown) => unknown }) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    }
    const ctx = { get: (name: string) => (name === 'webServer' ? server : undefined), subprocess: { spawn } }
    initCastServer(ctx as never, resolveConfig({ disableFrameRelay }) as never, { onChange: () => () => {} } as never, null)
    async function request(path: string): Promise<Record<string, unknown>> {
      let body = ''
      const res = { writeHead: () => undefined, write: () => true, end: (chunk?: unknown) => { body += String(chunk ?? '') }, on: () => undefined, once: () => undefined }
      const req = { method: 'GET', url: path, headers: { cookie: 'dsh-auth-test=1' }, async *[Symbol.asyncIterator]() { /* no body */ } }
      await routes.get(path.split('?')[0]!)!(req, res)
      return JSON.parse(body) as Record<string, unknown>
    }
    return { spawn, request }
  }

  it('starts the worker when Chrome is alive but only DevToolsActivePort says so', async () => {
    const chrome = await devtools(ID_A)
    await writePortFile(profileDir, `${chrome.port}\n${ID_A}`)
    const host = mountRoutes()
    await host.request('/api/ego/spaces')
    // Reaching ensureWorker() is the fix: the fast path used to answer
    // "no live agent browser" without ever starting the worker.
    expect(host.spawn).toHaveBeenCalledTimes(1)
  })

  it('still skips the worker when no browser is alive at all', async () => {
    await writePortFile(profileDir, `${await deadPort()}\n${ID_A}`)
    const host = mountRoutes()
    expect(await host.request('/api/ego/spaces')).toMatchObject({ ok: false, spaces: [], reason: 'no live agent browser' })
    expect(host.spawn).not.toHaveBeenCalled()
  })
  const paths = ['/api/ego/spaces', '/api/ego/thumb?targetId=abc123']
  it.each(paths)('reaches the worker for %s with an explicit target and no agent browser', async (path) => {
    const external = 'http://127.0.0.1:9223'
    const agent = 'ws://127.0.0.1:9222/devtools/browser/agent'
    vi.stubEnv('EGO_CAST_CDP_URL', ` ${external} `)
    vi.stubEnv('EGO_LINUX_CDP_URL', agent)
    vi.stubEnv('DSH_SUBPROCESS_RUNNER', 'synthetic-managed-value')
    vi.stubEnv('EGO_TEST_API_KEY', 'synthetic-credential')
    const host = mountRoutes()
    await host.request(path)
    expect(host.spawn).toHaveBeenCalledTimes(1)
    const expected = { EGO_LINUX_CDP_URL: external, ...((process.versions as { electron?: string }).electron ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE ?? '1' } : {}) }
    expect(host.spawn.mock.calls[0]![0].env).toEqual(expected)
    expect(process.env.EGO_LINUX_CDP_URL).toBe(agent)
  })

  it('keeps only the cast override and Electron guard in the child environment', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'electron')
    Object.defineProperty(process.versions, 'electron', { value: 'test', configurable: true })
    try {
      vi.stubEnv('EGO_CAST_CDP_URL', 'http://127.0.0.1:9223')
      vi.stubEnv('ELECTRON_RUN_AS_NODE', undefined)
      vi.stubEnv('DSH_SUBPROCESS_RUNNER', 'synthetic-managed-value')
      vi.stubEnv('EGO_TEST_API_KEY', 'synthetic-credential')
      const host = mountRoutes()
      await host.request('/api/ego/spaces')
      expect(host.spawn).toHaveBeenCalledTimes(1)
      expect(host.spawn.mock.calls[0]![0].env).toEqual({ EGO_LINUX_CDP_URL: 'http://127.0.0.1:9223', ELECTRON_RUN_AS_NODE: '1' })
    } finally {
      if (descriptor) Object.defineProperty(process.versions, 'electron', descriptor)
      else delete (process.versions as { electron?: string }).electron
    }
  })

  it.each(paths)('still skips %s when cast target is unset or blank', async (path) => {
    for (const value of [undefined, '  ']) {
      vi.stubEnv('EGO_CAST_CDP_URL', value)
      const host = mountRoutes()
      expect(await host.request(path)).toMatchObject({ ok: false, reason: 'no live agent browser' })
      expect(host.spawn).not.toHaveBeenCalled()
    }
  })

  it.each(paths)('does not spawn for %s if frame relay is disabled', async (path) => {
    vi.stubEnv('EGO_CAST_CDP_URL', 'http://127.0.0.1:9223')
    const host = mountRoutes(true)
    expect(await host.request(path)).toMatchObject({ ok: false, frameRelay: false })
    expect(host.spawn).not.toHaveBeenCalled()
  })
})

describe('worker wiring', () => {
  it('resolves through the shared discovery, reports the source, and never writes browser.json', async () => {
    const worker = await readFile(new URL('../src/worker/ego-cast-worker.ts', import.meta.url), 'utf8')
    expect(worker).toMatch(/resolveBrowserEndpoint\(\{ stateFile: BROWSER_STATE_FILE, profileDir: PROFILE_DIR \}\)/)
    expect(worker).toMatch(/const PROFILE_DIR = resolveEgoProfileDir\(\)/)
    expect(worker).toMatch(/browserConnected: !!active, browserStateSource: active\?\.source \?\? null, capture: manager\.status\(\)/)
    expect(worker).not.toMatch(/writeFile(?:Sync)?\(BROWSER_STATE_FILE/)
  })
})
