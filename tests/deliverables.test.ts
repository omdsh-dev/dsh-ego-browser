import { describe, it, expect, vi } from 'vitest'
import { deliverToSession } from '../src/index.ts'

const ctxWithTurn = (turn: number | undefined) =>
  ({
    get: (name: string) =>
      name === 'sessionProjections'
        ? { stateOf: () => (turn === undefined ? undefined : { lastTurn: turn }) }
        : undefined,
  }) as never

const execWith = (append: unknown) =>
  ({ callId: 'call-42', agent: { session: { append } } }) as never

describe('deliverToSession', () => {
  it('appends the same event the present tool emits', () => {
    const append = vi.fn()
    const ok = deliverToSession(ctxWithTurn(7), execWith(append), [
      { path: '/tmp/shot.png', description: 'Screenshot' },
    ])
    expect(ok).toBe(true)
    expect(append).toHaveBeenCalledWith('deliverables/presented', {
      turn: 7,
      callId: 'call-42',
      files: [{ path: '/tmp/shot.png', description: 'Screenshot' }],
    })
  })

  it('does nothing without files', () => {
    const append = vi.fn()
    expect(deliverToSession(ctxWithTurn(7), execWith(append), [])).toBe(false)
    expect(append).not.toHaveBeenCalled()
  })

  it('does nothing when the call has no initiating agent', () => {
    const append = vi.fn()
    expect(deliverToSession(ctxWithTurn(7), { callId: 'c' } as never, [{ path: '/tmp/a' }])).toBe(false)
    expect(append).not.toHaveBeenCalled()
  })

  it('does nothing when the session cannot append', () => {
    expect(
      deliverToSession(ctxWithTurn(7), { callId: 'c', agent: { session: {} } } as never, [
        { path: '/tmp/a' },
      ]),
    ).toBe(false)
  })

  it('does nothing when the turn projection is unavailable', () => {
    const append = vi.fn()
    expect(deliverToSession(ctxWithTurn(undefined), execWith(append), [{ path: '/tmp/a' }])).toBe(false)
    expect(append).not.toHaveBeenCalled()
  })

  it('does nothing when the host has no projection service', () => {
    const append = vi.fn()
    expect(deliverToSession({} as never, execWith(append), [{ path: '/tmp/a' }])).toBe(false)
    expect(append).not.toHaveBeenCalled()
  })

  it('never lets a delivery failure break the tool call', () => {
    const append = vi.fn(() => {
      throw new Error('session closed')
    })
    expect(deliverToSession(ctxWithTurn(3), execWith(append), [{ path: '/tmp/a' }])).toBe(false)
  })

  // dsh 0.3 deprecates `sessionProjections.stateOf` (a warning per key, and it
  // still throws for a stopped unit), so the agents service owns the read.
  describe('turn read path', () => {
    const ctxWithAgents = (turn: number | undefined) => {
      const stateOf = vi.fn()
      const turnBoundaryOf = vi.fn(() => (turn === undefined ? undefined : { lastTurn: turn }))
      const ctx = {
        get: (name: string) => {
          if (name === 'agents') return { turnBoundaryOf }
          if (name === 'sessionProjections') return { stateOf }
          return undefined
        },
      } as never
      return { ctx, stateOf, turnBoundaryOf }
    }

    it('prefers agents.turnBoundaryOf and never touches the deprecated registry', () => {
      const { ctx, stateOf, turnBoundaryOf } = ctxWithAgents(11)
      const append = vi.fn()
      expect(deliverToSession(ctx, execWith(append), [{ path: '/tmp/a' }])).toBe(true)
      expect(turnBoundaryOf).toHaveBeenCalledTimes(1)
      expect(stateOf).not.toHaveBeenCalled()
      expect(append).toHaveBeenCalledWith('deliverables/presented', {
        turn: 11,
        callId: 'call-42',
        files: [{ path: '/tmp/a' }],
      })
    })

    it('falls back to the projection registry on a host without the agents service', () => {
      const stateOf = vi.fn(() => ({ lastTurn: 5 }))
      const ctx = {
        get: (name: string) =>
          name === 'sessionProjections' ? { stateOf } : undefined,
      } as never
      const append = vi.fn()
      expect(deliverToSession(ctx, execWith(append), [{ path: '/tmp/b' }])).toBe(true)
      expect(stateOf).toHaveBeenCalledWith(expect.anything(), 'turnBoundary')
      expect(append).toHaveBeenCalledWith(
        'deliverables/presented',
        expect.objectContaining({ turn: 5 }),
      )
    })

    it('falls back when the agents service has no turnBoundaryOf', () => {
      const stateOf = vi.fn(() => ({ lastTurn: 9 }))
      const ctx = {
        get: (name: string) => {
          if (name === 'agents') return {}
          if (name === 'sessionProjections') return { stateOf }
          return undefined
        },
      } as never
      expect(deliverToSession(ctx, execWith(vi.fn()), [{ path: '/tmp/c' }])).toBe(true)
      expect(stateOf).toHaveBeenCalledTimes(1)
    })

    it('reports no turn when the agents read yields none', () => {
      const { ctx } = ctxWithAgents(undefined)
      const append = vi.fn()
      expect(deliverToSession(ctx, execWith(append), [{ path: '/tmp/d' }])).toBe(false)
      expect(append).not.toHaveBeenCalled()
    })
  })
})

describe('deliverable wiring', () => {
  it('screenshot and download tools declare a deliver callback', async () => {
    const source = await import('node:fs').then((fs) =>
      fs.readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8'),
    )
    expect(source).toContain("description: selector === '' ? 'Screenshot'")
    expect(source).toContain('`Download: ${name}`')
    expect(source).toContain('deliverToSession(ctx, exec, opts.deliverFiles(args, finalValue))')
  })
})
