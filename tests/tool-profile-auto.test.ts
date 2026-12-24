import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, AUTO_ACTIVATION_NOTE, AUTO_CORE_TOOL_NAMES, LITE_TOOL_NAMES } from '../src/index.ts'
import type { EgoContext, SpawnSpec, ToolExec } from '../src/types.ts'

// apply() consults the ffmpeg installation manager once at mount; keep it inert.
vi.mock('../src/ffmpeg-installation.ts', () => ({
  getSharedFfmpegInstallationManager: () => ({ check: async () => ({}) }),
}))

// Control the mount-time browser probe: the real reader scans the local
// profile dirs, which would make activation depend on the test machine.
const { readBrowserStateMock } = vi.hoisted(() => ({
  readBrowserStateMock: vi.fn(async () => ({ running: false })),
}))
vi.mock('../src/worker-client.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/worker-client.ts')>()
  return { ...original, readBrowserStateWithFallback: () => readBrowserStateMock() }
})

type RegisteredTool = {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute(args: Record<string, unknown>, exec: ToolExec): Promise<unknown>
}
type Captured = { tool: RegisteredTool }
type Registry = {
  map: Map<string, Captured>
  register(tool: RegisteredTool): () => void
  effect(factory: () => unknown): void
}

function scope(disposers: (() => unknown)[]): Registry {
  const map = new Map<string, Captured>()
  return {
    map,
    register(tool) {
      if (map.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered`)
      map.set(tool.name, { tool })
      return () => { map.delete(tool.name) }
    },
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose as () => unknown)
    },
  }
}

function reader(text: string) { return { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) } }

/** The 38-tool surface as registered today by the full profile. */
const FULL_TOOL_NAMES = [
  'ego_auth_flush', 'ego_captcha', 'ego_cdp', 'ego_check', 'ego_click', 'ego_cli',
  'ego_dialog', 'ego_doctor', 'ego_download', 'ego_drag', 'ego_dsh_open', 'ego_fill', 'ego_help',
  'ego_hover', 'ego_http', 'ego_js', 'ego_key', 'ego_login_import', 'ego_navigate',
  'ego_page_info', 'ego_read_element', 'ego_replay', 'ego_screenshot', 'ego_script',
  'ego_scroll', 'ego_select', 'ego_snapshot', 'ego_space_close', 'ego_space_open',
  'ego_status', 'ego_tabs', 'ego_upload', 'ego_verify', 'ego_wait', 'ego_wait_for_human',
  'ego_wait_for_response', 'ego_wait_for_selector', 'ego_wait_for_url',
]

type FakeAgent = { session: { id: string }; ctx: { tools: { register(tool: RegisteredTool): () => void }; effect(factory: () => unknown): void }; tools: Registry }

function bench(config: Record<string, unknown> = {}, shared?: { registry: Map<string, Captured> }) {
  const registry = shared?.registry ?? new Map<string, Captured>()
  const disposers: (() => unknown)[] = []
  const spawn = vi.fn((_spec: SpawnSpec) => ({
    done: Promise.resolve({ exitCode: 0, signal: null }),
    collected: { stdout: reader('@@DSH_RESULT@@{"ok":true}'), stderr: reader('') },
  }))
  const ctx = {
    tools: { register: (tool: RegisteredTool) => {
      if (registry.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered`)
      registry.set(tool.name, { tool })
      return () => { registry.delete(tool.name) }
    } },
    subprocess: { spawn },
    get: () => undefined,
    effect: (factory: () => unknown) => {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose as () => unknown)
    },
    inject: () => {},
  }
  apply(ctx as unknown as EgoContext, { chromePath: '/fake/chrome', ...config })

  const agents = new Map<string, FakeAgent>()
  const agent = (id: string): FakeAgent => {
    let a = agents.get(id)
    if (a === undefined) {
      const agentDisposers: (() => unknown)[] = []
      const tools = scope(agentDisposers)
      a = {
        session: { id },
        tools,
        ctx: { tools: { register: (tool) => tools.register(tool) }, effect: tools.effect },
      }
      agents.set(id, a)
    }
    return a
  }
  // A host view: global registrations plus the agent's own scope. Nearer
  // (agent) registrations win, as in DSH's layered registry.
  const visibleNames = (a: FakeAgent) => [...new Set([...registry.keys(), ...a.tools.map.keys()])].sort()
  const names = () => [...registry.keys()].sort()
  const call = (name: string, args: Record<string, unknown> = {}, a?: FakeAgent) => {
    const entry = a?.tools.map.get(name) ?? registry.get(name)
    if (!entry) throw new Error(`no visible tool ${name}`)
    const exec = { signal: new AbortController().signal, callId: 'test', name, arguments: args, agent: a } as unknown as ToolExec
    return entry.tool.execute(args, exec)
  }
  return {
    registry, names, agent, visibleNames, call, spawn,
    longTail: () => FULL_TOOL_NAMES.filter((name) => !AUTO_CORE_TOOL_NAMES.has(name)).sort(),
    dispose: () => {
      // Agent-scope effects unwind first (agent disposal), then the plugin's.
      for (const a of agents.values()) a.tools.map.clear()
      disposers.reverse().forEach((fn) => fn())
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  readBrowserStateMock.mockReset()
  readBrowserStateMock.mockResolvedValue({ running: false })
})

describe('toolProfile=auto lazy long tail (issues #119/#144/#148)', () => {
  it('registers only the 8-tool core at mount; the long tail exists nowhere until a session uses it', () => {
    const b = bench({ toolProfile: 'auto' })
    expect(AUTO_CORE_TOOL_NAMES.size).toBe(8)
    expect(b.names()).toEqual([...AUTO_CORE_TOOL_NAMES].sort())
    const a = b.agent('session-a')
    expect(b.visibleNames(a)).toEqual([...AUTO_CORE_TOOL_NAMES].sort())
    expect(b.longTail()).toHaveLength(30)
    b.dispose()
  })

  it('activates the full surface for the calling session only; other sessions stay at the 8-tool core', async () => {
    const b = bench({ toolProfile: 'auto' })
    const a = b.agent('session-a')
    const other = b.agent('session-b')
    await b.call('ego_status', {}, a)
    expect(b.visibleNames(a)).toEqual(FULL_TOOL_NAMES.sort())
    expect(b.visibleNames(other)).toEqual([...AUTO_CORE_TOOL_NAMES].sort())
    // The long tail is not registered in the root scope (#144).
    expect(b.names()).toEqual([...AUTO_CORE_TOOL_NAMES].sort())
    // Activation is sticky for the same agent.
    expect(b.visibleNames(a)).toEqual(FULL_TOOL_NAMES.sort())
    // The second session arms on its own first call.
    await b.call('ego_help', { topic: 'overview' }, other)
    expect(b.visibleNames(other)).toEqual(FULL_TOOL_NAMES.sort())
    b.dispose()
  })

  it('does not pre-activate when an agent browser is already running at mount (#148)', async () => {
    readBrowserStateMock.mockResolvedValue({ running: true })
    const b = bench({ toolProfile: 'auto' })
    await Promise.resolve()
    await Promise.resolve()
    const fresh = b.agent('fresh-session')
    expect(b.visibleNames(fresh)).toEqual([...AUTO_CORE_TOOL_NAMES].sort())
    await b.call('ego_status', {}, fresh)
    expect(b.visibleNames(fresh)).toEqual(FULL_TOOL_NAMES.sort())
    b.dispose()
  })

  it('tells the model in every core description that a call activates the rest', async () => {
    const b = bench({ toolProfile: 'auto' })
    const a = b.agent('session-a')
    for (const name of AUTO_CORE_TOOL_NAMES) {
      expect(b.registry.get(name)!.tool.description, name).toContain(AUTO_ACTIVATION_NOTE.trim())
      expect(b.registry.get(name)!.tool.description, name).toContain('enables all remaining browser tools')
    }
    await b.call('ego_status', {}, a)
    // Long-tail descriptions stay clean: they are only visible after arming.
    for (const name of b.longTail()) {
      expect(a.tools.map.get(name)!.tool.description, name).not.toContain('enables all remaining browser tools')
    }
    b.dispose()
  })

  it('falls back to root registration when the host has no agent-scoped tools (pre-0.3)', async () => {
    const b = bench({ toolProfile: 'auto' })
    await b.call('ego_status', {})
    expect(b.names()).toEqual(FULL_TOOL_NAMES.sort())
    b.dispose()
  })
})

describe('toolProfile=full / lite regression', () => {
  it('full still registers all 38 tools globally', () => {
    const b = bench({ toolProfile: 'full' })
    expect(b.names()).toEqual(FULL_TOOL_NAMES.sort())
    for (const [, { tool }] of b.registry) expect(tool.description).not.toContain('enables all remaining browser tools')
    b.dispose()
  })

  it('lite still registers exactly the compact set', () => {
    const b = bench({ toolProfile: 'lite' })
    expect(b.names()).toEqual([...LITE_TOOL_NAMES].sort())
    expect(LITE_TOOL_NAMES.size).toBe(20)
    b.dispose()
  })

  it('the default stays full', () => {
    const b = bench()
    expect(b.names()).toEqual(FULL_TOOL_NAMES.sort())
    b.dispose()
  })
})

describe('toolProfile switching across mounts', () => {
  it('a remount after switching the profile re-registers the right set without duplicates', () => {
    // One shared registry, as the host would see across a remount: the old
    // mount's disposers must clear the names before the new mount registers.
    const shared = { registry: new Map<string, Captured>() }
    const b = bench({ toolProfile: 'auto' }, shared)
    expect(b.names()).toEqual([...AUTO_CORE_TOOL_NAMES].sort())
    // Switching the profile is a registration-time decision (as with lite), so
    // it takes effect on the next mount. A mount on top of a live one would
    // collide on the already-registered core names, exactly like the real registry:
    expect(() => bench({ toolProfile: 'full' }, shared)).toThrow('already registered')
    // The plugin's effect disposers clean the old mount up on unmount.
    b.dispose()
    expect(shared.registry.size).toBe(0)
    // Remount with the full profile: the complete surface, no gating.
    const b2 = bench({ toolProfile: 'full' }, shared)
    expect(b2.names()).toEqual(FULL_TOOL_NAMES.sort())
    b2.dispose()
    // And back to auto: only the core is registered until a session uses it.
    const b3 = bench({ toolProfile: 'auto' }, shared)
    expect(b3.names()).toEqual([...AUTO_CORE_TOOL_NAMES].sort())
    b3.dispose()
  })
})
