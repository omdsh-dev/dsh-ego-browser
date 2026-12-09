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
type RegisterOptions = { when?: (context: unknown) => boolean | Promise<boolean> }
type Captured = { tool: RegisteredTool; options?: RegisterOptions }
function reader(text: string) { return { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) } }

/** The 37-tool surface as registered today by the full profile. */
const FULL_TOOL_NAMES = [
  'ego_auth_flush', 'ego_captcha', 'ego_cdp', 'ego_check', 'ego_click', 'ego_cli',
  'ego_dialog', 'ego_doctor', 'ego_download', 'ego_drag', 'ego_fill', 'ego_help',
  'ego_hover', 'ego_http', 'ego_js', 'ego_key', 'ego_login_import', 'ego_navigate',
  'ego_page_info', 'ego_read_element', 'ego_replay', 'ego_screenshot', 'ego_script',
  'ego_scroll', 'ego_select', 'ego_snapshot', 'ego_space_close', 'ego_space_open',
  'ego_status', 'ego_tabs', 'ego_upload', 'ego_verify', 'ego_wait', 'ego_wait_for_human',
  'ego_wait_for_response', 'ego_wait_for_selector', 'ego_wait_for_url',
]

function bench(config: Record<string, unknown> = {}, shared?: { registry: Map<string, Captured> }) {
  const registry = shared?.registry ?? new Map<string, Captured>()
  const disposers: (() => unknown)[] = []
  const spawn = vi.fn((_spec: SpawnSpec) => ({
    done: Promise.resolve({ exitCode: 0, signal: null }),
    collected: { stdout: reader('@@DSH_RESULT@@{"ok":true}'), stderr: reader('') },
  }))
  const ctx = {
    tools: {
      register: (tool: RegisteredTool, options?: RegisterOptions) => {
        // Mirror the real DSH registry: a duplicate name in one layer throws.
        if (registry.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered`)
        registry.set(tool.name, { tool, options })
        return () => registry.delete(tool.name)
      },
    },
    subprocess: { spawn },
    get: () => undefined,
    effect: (factory: () => unknown) => {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose as () => unknown)
    },
    inject: () => {},
  }
  apply(ctx as unknown as EgoContext, { chromePath: '/fake/chrome', ...config })
  const exec = { signal: new AbortController().signal, callId: 'test', name: '', arguments: {} } as ToolExec
  const names = () => [...registry.keys()].sort()
  /** The step-admission the DSH agent loop would see: names with no `when`, plus lazy names whose predicate is currently true. */
  const admittedNames = () => [...registry.entries()]
    .filter(([, { options }]) => options?.when === undefined || options.when({}))
    .map(([name]) => name)
    .sort()
  return {
    registry,
    names,
    admittedNames,
    lazyNames: () => [...registry.entries()].filter(([, { options }]) => options?.when !== undefined).map(([name]) => name).sort(),
    call: (name: string, args: Record<string, unknown> = {}) => registry.get(name)!.tool.execute(args, exec),
    spawn,
    dispose: () => { disposers.reverse().forEach((fn) => fn()) },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  readBrowserStateMock.mockReset()
  readBrowserStateMock.mockResolvedValue({ running: false })
})

describe('toolProfile=auto lazy long tail (issue #119)', () => {
  it('admits exactly the 8-tool core at mount, with the other 29 gated behind a false `when` predicate', () => {
    const b = bench({ toolProfile: 'auto' })
    expect(AUTO_CORE_TOOL_NAMES.size).toBe(8)
    // The model-facing surface (what the agent loop's per-step resolve()
    // admits into the prompt) is exactly the 8-tool core.
    expect(b.admittedNames()).toEqual([...AUTO_CORE_TOOL_NAMES].sort())
    // The core is unconditionally admitted (no `when`).
    for (const name of AUTO_CORE_TOOL_NAMES) {
      expect(b.registry.get(name)!.options?.when, name).toBeUndefined()
    }
    // The long tail is registered (with a `when` predicate) but not admitted yet.
    expect(b.lazyNames().sort()).toEqual(FULL_TOOL_NAMES.filter((name) => !AUTO_CORE_TOOL_NAMES.has(name)).sort())
    expect(b.lazyNames()).toHaveLength(37 - 8)
    // Every gated predicate is false before activation.
    for (const [name, { options }] of b.registry) {
      if (options?.when) expect(options.when({}), name).toBe(false)
    }
    b.dispose()
  })

  it('admits the full 37-tool surface after one ego_* call, and keeps the core', async () => {
    const b = bench({ toolProfile: 'auto' })
    expect(b.admittedNames()).toHaveLength(8)
    await b.call('ego_status', {})
    // The first call flips the sticky flag: the next model step's resolution
    // admits every registered tool.
    expect(b.admittedNames()).toEqual(FULL_TOOL_NAMES.sort())
    // Core tools remain unconditionally registered (no `when`).
    for (const name of AUTO_CORE_TOOL_NAMES) {
      expect(b.registry.get(name)!.options?.when, name).toBeUndefined()
    }
    // Sticky: a second resolution admits the same set (no re-arming).
    expect(b.admittedNames()).toEqual(FULL_TOOL_NAMES.sort())
    b.dispose()
  })

  it('admits the full set immediately when an agent browser is already running at mount', async () => {
    readBrowserStateMock.mockResolvedValue({ running: true })
    const b = bench({ toolProfile: 'auto' })
    await vi.waitFor(() => {
      expect(b.admittedNames()).toEqual(FULL_TOOL_NAMES.sort())
    })
    // A call never changes the sticky set.
    await b.call('ego_help', { topic: 'overview' })
    expect(b.admittedNames()).toEqual(FULL_TOOL_NAMES.sort())
    b.dispose()
  })

  it('tells the model in every core description that a call activates the rest', () => {
    const b = bench({ toolProfile: 'auto' })
    for (const name of AUTO_CORE_TOOL_NAMES) {
      expect(b.registry.get(name)!.tool.description, name).toContain(AUTO_ACTIVATION_NOTE.trim())
      expect(b.registry.get(name)!.tool.description, name).toContain('enables all remaining browser tools')
    }
    // Lazy tools are invisible until activation, so they carry no hint.
    for (const [name, { tool, options }] of b.registry) {
      if (options?.when) {
        expect(tool.description, name).not.toContain('enables all remaining browser tools')
      }
    }
    b.dispose()
  })
})

describe('toolProfile=full / lite regression', () => {
  it('full still registers all 37 tools with no `when` gating', () => {
    const b = bench({ toolProfile: 'full' })
    expect(b.names()).toEqual(FULL_TOOL_NAMES.sort())
    for (const [, { options }] of b.registry) expect(options?.when).toBeUndefined()
    for (const [, { tool }] of b.registry) expect(tool.description).not.toContain('enables all remaining browser tools')
    b.dispose()
  })

  it('lite still registers exactly the compact set with no `when` gating', () => {
    const b = bench({ toolProfile: 'lite' })
    expect(b.names()).toEqual([...LITE_TOOL_NAMES].sort())
    expect(LITE_TOOL_NAMES.size).toBe(20)
    for (const [, { options }] of b.registry) expect(options?.when).toBeUndefined()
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
    expect(b.admittedNames()).toEqual([...AUTO_CORE_TOOL_NAMES].sort())
    expect(b.names()).toEqual(FULL_TOOL_NAMES.sort())
    // Switching the profile is a registration-time decision (as with lite), so
    // it takes effect on the next mount. A mount on top of a live one would
    // collide on the already-registered names, exactly like the real registry:
    expect(() => bench({ toolProfile: 'full' }, shared)).toThrow('already registered')
    // The plugin's effect disposers clean the old mount up on unmount.
    b.dispose()
    expect(shared.registry.size).toBe(0)
    // Remount with the full profile: the complete surface, no `when` gating.
    const b2 = bench({ toolProfile: 'full' }, shared)
    expect(b2.names()).toEqual(FULL_TOOL_NAMES.sort())
    expect(b2.lazyNames()).toHaveLength(0)
    b2.dispose()
    // And back to auto: only the core is admitted, and nothing is duplicated.
    const b3 = bench({ toolProfile: 'auto' }, shared)
    expect(b3.admittedNames()).toEqual([...AUTO_CORE_TOOL_NAMES].sort())
    expect(b3.names()).toEqual(FULL_TOOL_NAMES.sort())
    expect(b3.lazyNames()).toHaveLength(29)
    b3.dispose()
  })
})
