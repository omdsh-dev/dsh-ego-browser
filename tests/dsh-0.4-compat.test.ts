import { existsSync, readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolsService, defineTool, projectToolSchema } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { isRemoteJsonValue, remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'

vi.mock('../src/ffmpeg-installation.ts', () => ({
  getSharedFfmpegInstallationManager: () => ({ check: async () => ({}) }),
}))

vi.mock('../src/worker-client.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/worker-client.ts')>()
  return { ...original, readBrowserStateWithFallback: async () => ({ running: false }) }
})

import { apply, LITE_TOOL_NAMES } from '../src/index.ts'
import { Config, resolveConfig, unwrapVolatile } from '../src/config.ts'
import { EgoRemoteGateway, EGO_REMOTE_NAMESPACE, normalizeWatchRequest } from '../src/remote.ts'
import type { EgoContext } from '../src/types.ts'

const EXPECTED_FULL_TOOL_COUNT = 38

function makeHost() {
  const ctx = new Context()
  // Minimal host systemPrompt seam for ToolsService's constructor; no section()
  // method, which the plugin's rules prompt feature-detects and skips.
  ctx.provide('systemPrompt', { tools: () => () => {} })
  new ToolsService(ctx)
  ctx.tools.setRoot(new NativeToolRegistry())
  return ctx
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('DSH 0.4.0-alpha.1 manifest and compatibility gate', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    engines: { dsh: string }
    dsh: { engines: { dsh: string }; client: { platform: string; inject?: string[] }; bundle: { patch: string } }
    exports: Record<string, unknown>
    peerDependencies: Record<string, string>
  }

  it('keeps the engines.dsh lower bound admitting both 0.3.0-rc.4 and 0.4.0-alpha.1', () => {
    expect(pkg.engines.dsh).toBe('>=0.1.2-rc.1')
    expect(pkg.dsh.engines.dsh).toBe(pkg.engines.dsh)
  })

  it('declares a 0.4 parseDshClient-compatible client block and bundle patch file', () => {
    expect(pkg.dsh.client.platform).toBe('web')
    for (const item of pkg.dsh.client.inject ?? []) expect(typeof item).toBe('string')
    const clientExport = pkg.exports['./client']
    expect(typeof clientExport === 'string' || (typeof clientExport === 'object' && clientExport !== null)).toBe(true)
    expect(existsSync(new URL(`../${pkg.dsh.bundle.patch}`, import.meta.url))).toBe(true)
  })

  it('keeps peer ranges open lower bounds that admit 0.4.0-alpha.1', () => {
    for (const name of ['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-settings', '@deepseek-ai/dsh-typert-protocol']) {
      expect(pkg.peerDependencies[name]).toMatch(/^>=0\.\d+\.\d+(?:-[\w.]+)?$/)
    }
    expect(pkg.peerDependencies['@deepseek-ai/dsh-tools']).toBe('>=0.1.2-rc.1')
    expect(pkg.peerDependencies['@deepseek-ai/dsh-settings']).toBe('>=0.1.2-rc.1')
  })
})

describe('DSH 0.4.0-alpha.1 real ToolsService integration', () => {
  it('mounts the full profile into real 0.4 ToolsService and unregisters on fiber dispose', async () => {
    const ctx = makeHost()
    const fiber = ctx.plugin(apply as unknown as (ctx: Context, config: Record<string, unknown>) => void, { toolProfile: 'full' })
    await fiber

    const egoTools = ctx.tools.getAll().filter((tool) => tool.name.startsWith('ego_'))
    expect(egoTools).toHaveLength(EXPECTED_FULL_TOOL_COUNT)
    for (const tool of egoTools) {
      const projected = projectToolSchema(tool, false)
      expect(projected.name).toBe(tool.name)
      expect(projected.parameters.type).toBe('object')
      expect(tool.description.length).toBeGreaterThan(0)
    }

    await fiber.dispose()
    expect(ctx.tools.getAll().filter((tool) => tool.name.startsWith('ego_'))).toHaveLength(0)
  })

  it('keeps the lite profile filtered under the real 0.4 registry', async () => {
    const ctx = makeHost()
    const fiber = ctx.plugin(apply as unknown as (ctx: Context, config: Record<string, unknown>) => void, { toolProfile: 'lite' })
    await fiber

    const egoNames = ctx.tools.getAll().filter((tool) => tool.name.startsWith('ego_')).map((tool) => tool.name).sort()
    expect(egoNames).toEqual([...LITE_TOOL_NAMES].sort())
    await fiber.dispose()
  })

  it('produces tools accepted by the real 0.4 defineTool output validator', () => {
    const tool = defineTool({
      name: 'ego_shape_probe',
      description: 'probe',
      parameters: { value: { type: 'string' } },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async () => ({ ok: true }),
    })
    expect(projectToolSchema(tool, false).name).toBe('ego_shape_probe')
  })

  it('documents 0.4 registry semantics relevant to #144: register takes 1 arg, ignores `when`, and restrict rejects unscoped ctx', () => {
    expect(ToolsService.prototype.register.length).toBe(1)
    const ctx = makeHost()
    const dispose = (ctx.tools.register as (...args: unknown[]) => () => void)(
      defineTool({
        name: 'ego_when_probe',
        description: 'probe',
        parameters: {},
        output: {
          schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
          render: () => [{ type: 'text', text: 'ok' }],
        },
        execute: async () => ({ ok: true }),
      }),
      { when: () => false },
    )
    // Extra `{ when }` is ignored: the tool is unconditionally visible.
    expect(ctx.tools.getRegistration('ego_when_probe')).toBeDefined()
    expect(() => ctx.tools.restrict({ allow: ['ego_when_probe'] })).toThrow(/scoped context/)
    dispose()
  })
})

describe('DSH 0.4.0-alpha.1 Remote and volatile settings contracts', () => {
  it('registers EgoRemoteGateway on real Cordis 4.2 and exposes direct markers on the service proxy', async () => {
    const ctx = new Context()
    const statusPayload = { relay: true, executor: {}, watch: { watching: false }, login: {} }
    const gw = new EgoRemoteGateway(ctx as unknown as EgoContext, {
      status: async () => statusPayload,
      watch: async (lease) => ({ ok: true, action: lease.action }),
    })

    const bound = ctx.get(EGO_REMOTE_NAMESPACE) as EgoRemoteGateway
    expect(bound).toBeDefined()
    expect(gw.typertRemote.serviceKey).toBe(EGO_REMOTE_NAMESPACE)
    expect(gw.typertRemote.namespace).toBe(EGO_REMOTE_NAMESPACE)
    const markers = remoteMethods(bound).map((m) => ({ name: m.exportName ?? m.method, kind: m.invocation.kind }))
    expect(markers).toEqual([
      { name: 'status', kind: 'direct' },
      { name: 'watch', kind: 'direct' },
    ])
    // 0.4 typert-protocol checks cross-realm plain prototypes via cosmokit/hasPlainPrototype.
    expect(isRemoteJsonValue(statusPayload)).toBe(true)
    expect(isRemoteJsonValue(await gw.watch({ action: 'start', clientId: 'c1' }))).toBe(true)
    expect(normalizeWatchRequest({ action: 'stop', clientId: 'c1' })).toEqual({ action: 'stop', clientId: 'c1' })
  })

  it('exposes schemastery ~standard branding and volatile meta surviving dsh-settings toJSON() round-trip', () => {
    const schema = Config as unknown as Record<string, unknown>
    expect((schema['~standard'] as { vendor: string }).vendor).toBe('schemastery')
    expect(typeof (schema['~standard'] as { validate: unknown }).validate).toBe('function')

    // Mirrors dsh-settings/src/schema.ts plainSchema(): new z(schema.toJSON()) and walk dict.meta.volatile.
    const roundTripped = new z((Config as unknown as { toJSON(): never }).toJSON())
    expect(roundTripped.type).toBe('object')
    const dict = (roundTripped as unknown as { dict: Record<string, { meta: { volatile?: boolean } }> }).dict
    expect(dict.chromePath.meta.volatile).toBe(true)
    expect(dict.toolProfile.meta.volatile).toBe(true)

    const parse = Config as unknown as (value: Record<string, unknown>) => Record<string, unknown>
    const parsed = parse({ chromePath: '/tmp/chrome', toolProfile: 'auto' })
    const plain: Record<string, unknown> = {}
    for (const key of Object.keys(parsed)) plain[key] = unwrapVolatile(parsed[key])
    expect(plain.chromePath).toBe('/tmp/chrome')
    expect(plain.toolProfile).toBe('auto')
    expect(resolveConfig(plain).toolProfile).toBe('auto')
  })

  it('keeps EgoContext ToolRegistrar structural compatibility with 1-arg register', () => {
    const ctx = { tools: { register: (tool: unknown) => tool } } as unknown as EgoContext
    expect(typeof ctx.tools.register).toBe('function')
  })
})

describe('auto toolProfile on the real 0.4 registry (#144/#148)', () => {
  it('registers the 8-tool core globally and arms the 30-tool tail in the calling agent scope only', async () => {
    const ctx = makeHost()
    const fiber = ctx.plugin(apply as unknown as (ctx: Context, config: Record<string, unknown>) => void, { toolProfile: 'auto' })
    await fiber

    type ScopedAgent = { session: { id: string }; ctx?: Context }
    const namesFor = (scope?: object) => ctx.tools.getAll(scope)
      .filter((tool) => tool.name.startsWith('ego_'))
      .map((tool) => tool.name)
      .sort()
    expect(namesFor()).toHaveLength(8)

    const agentA: ScopedAgent = { session: { id: 'session-a' } }
    const agentB: ScopedAgent = { session: { id: 'session-b' } }
    const scopeA = createScope(ctx, agentA)
    const scopeB = createScope(ctx, agentB)
    agentA.ctx = scopeA.ctx
    agentB.ctx = scopeB.ctx
    expect(namesFor(agentA)).toHaveLength(8)
    expect(namesFor(agentB)).toHaveLength(8)

    const exec = (agent: ScopedAgent) => ({
      callId: 'call-1', name: 'ego_help', arguments: { topic: 'list' },
      signal: new AbortController().signal, agent,
    }) as never
    await ctx.tools.get('ego_help', agentA)!.execute({ topic: 'list' }, exec(agentA))

    // Only the calling agent's own scope gained the long tail.
    expect(namesFor(agentA)).toHaveLength(38)
    expect(namesFor(agentB)).toEqual(namesFor())
    expect(namesFor(agentB)).toHaveLength(8)
    // Nothing was re-registered in the root layer.
    expect(namesFor()).toHaveLength(8)

    await ctx.tools.get('ego_help', agentB)!.execute({ topic: 'list' }, exec(agentB))
    expect(namesFor(agentB)).toHaveLength(38)

    // Disposing the agent scope unwinds the agent's tail with it.
    await scopeA.dispose()
    expect(namesFor(agentB)).toHaveLength(38)
    await scopeB.dispose()
    await fiber.dispose()
    expect(namesFor()).toHaveLength(0)
  })
})
