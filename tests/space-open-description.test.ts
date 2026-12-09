import { describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index.ts'
import type { EgoContext, ToolExec } from '../src/types.ts'

// apply() consults the ffmpeg installation manager once at mount; keep it inert.
vi.mock('../src/ffmpeg-installation.ts', () => ({
  getSharedFfmpegInstallationManager: () => ({ check: async () => ({}) }),
}))

type SpaceOpenTool = {
  name: string
  description: string
  parameters: {
    properties: Record<string, { type?: string; description?: string }>
    required?: string[]
  }
  execute(args: Record<string, unknown>, exec: ToolExec): Promise<unknown>
}

/**
 * Register the real tool surface with the given raw config and return the
 * captured ego_space_open handle. The settings bridge is pointed at the apply
 * config (no .register service), so resolveConfig sees isolateSpaces /
 * sessionScopedSpaces exactly as a host would.
 */
function spaceOpenTool(config: Record<string, unknown> = {}): SpaceOpenTool {
  const tools = new Map<string, SpaceOpenTool>()
  const ctx = {
    tools: {
      register: (tool: SpaceOpenTool) => {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    subprocess: { spawn: vi.fn() },
    get: () => undefined,
    effect: () => {},
    inject: (names: readonly string[], callback: (sctx: unknown) => void) => {
      if (names[0] === 'settings') callback({ settings: {} })
    },
  }
  apply(ctx as unknown as EgoContext, config)
  const tool = tools.get('ego_space_open')
  if (!tool) throw new Error('ego_space_open was not registered')
  return tool
}

describe('ego_space_open description matches the configured space model', () => {
  it('default config (session-scoped spaces on) no longer points at the shared \'default\' space', () => {
    const tool = spaceOpenTool()
    expect(tool.description).toContain('dsh-agent-<sid8>')
    expect(tool.description).toContain('ego_tabs list')
    expect(tool.description).toContain("Do NOT pass 'default'")
    expect(tool.description).not.toMatch(/ALWAYS use or reuse the single 'default' space/)
    expect(tool.description).toContain('Login credentials automatically persist')

    const name = tool.parameters.properties.name
    expect(name.description).toContain('dsh-agent-<sid8>')
    expect(name.description).toContain('ego_tabs list')
    expect(name.description).toContain("Do NOT pass 'default'")
    expect(name.description).not.toContain("ALWAYS specify 'default'")
  })

  it('uses the configured default space as the session space base', () => {
    const tool = spaceOpenTool({ defaultSpace: 'work' })
    expect(tool.description).toContain('work-<sid8>')
    expect(tool.description).not.toContain('dsh-agent-<sid8>')
    expect(tool.parameters.properties.name.description).toContain('work-<sid8>')
    expect(tool.parameters.properties.name.description).not.toContain('dsh-agent-<sid8>')
  })

  it('keeps the persistent-profile \'default\' wording when session scoping is off', () => {
    const tool = spaceOpenTool({ sessionScopedSpaces: false })
    expect(tool.description).toContain("ALWAYS use or reuse the single 'default' space")
    expect(tool.description).not.toContain('dsh-agent-<sid8>')
    expect(tool.parameters.properties.name.description).toContain("ALWAYS specify 'default'")
  })

  it('keeps the sandbox wording when isolateSpaces is on', () => {
    const tool = spaceOpenTool({ isolateSpaces: true })
    expect(tool.description).toBe('Open (or reuse) an ego-lite task space in isolated sandbox mode.')
    expect(tool.parameters.properties.name.description).toBe('Task-space name or numeric id.')
  })

  it('keeps the name parameter required in every mode', () => {
    expect(spaceOpenTool().parameters.required).toContain('name')
    expect(spaceOpenTool({ sessionScopedSpaces: false }).parameters.required).toContain('name')
    expect(spaceOpenTool({ isolateSpaces: true }).parameters.required).toContain('name')
  })
})
