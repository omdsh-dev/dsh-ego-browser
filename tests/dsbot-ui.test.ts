import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

// @ts-ignore — ui/dsbot.mjs is a plain ESM artifact shipped to the DS Bot
// desktop host, not part of the tsconfig projects.
import * as adapter from '../ui/dsbot.mjs'

interface FakeCtx {
  get: (name: string) => unknown
  slot?: (spec: Record<string, unknown>, component: unknown) => () => void
  style?: (css: string) => () => void
  effect?: (fn: () => void | (() => void)) => () => void
}

function makeFakeCtx(react: unknown) {
  const registrations: { spec: Record<string, unknown>; component: unknown }[] = []
  const disposed: string[] = []
  const styles: string[] = []
  const ctx: FakeCtx = {
    get: (name) => (name === 'react' ? react : undefined),
    slot: (spec, component) => {
      registrations.push({ spec, component })
      return () => disposed.push(String(spec.id ?? spec.name ?? 'entry'))
    },
    style: (css) => {
      styles.push(css)
      return () => disposed.push('style')
    },
    effect: (fn) => {
      const cleanup = fn()
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
  }
  return { ctx, registrations, disposed, styles }
}

describe('dsBot desktop UI adapter contract (#120)', () => {
  it('package.json declares dsBot.ui and ships ui/ in files', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dsBot?: { ui?: unknown }
      files?: unknown
    }
    expect(pkg.dsBot).toBeTruthy()
    expect(pkg.dsBot!.ui).toBe('./ui/dsbot.mjs')
    expect(Array.isArray(pkg.files)).toBe(true)
    expect(pkg.files as string[]).toContain('ui/')
  })

  it('the module exports apply as both named and default export', () => {
    expect(typeof adapter.apply).toBe('function')
    expect((adapter as { default?: unknown }).default).toBe(adapter.apply)
  })

  it('apply registers a sidebar.right.pane.tab entry and returns a disposer', () => {
    const fakeReact = {
      createElement: (...args: unknown[]) => ({ $$typeof: Symbol.for('react.element'), args }),
    }
    const { ctx, registrations, disposed, styles } = makeFakeCtx(fakeReact)

    const dispose = adapter.apply(ctx)
    expect(typeof dispose).toBe('function')

    expect(registrations).toHaveLength(1)
    const { spec, component } = registrations[0]!
    expect(spec.name).toBe('sidebar.right.pane.tab')
    expect(spec.id).toBe('ego-browser')
    expect(typeof spec.priority).toBe('number')
    const meta = spec.meta as { label?: unknown; icon?: unknown }
    expect(meta.label).toBe('Agent 浏览器')
    expect(typeof meta.icon).toBe('function')
    expect(typeof component).toBe('function')

    // The panel stylesheet rides ctx.style (no url()/@import, so the host's
    // CSSOM sanitizer keeps it).
    expect(styles.length).toBe(1)
    expect(styles[0]).not.toMatch(/url\s*\(|@import/)

    // Disposing the adapter disposes the slot registration.
    dispose()
    expect(disposed).toContain('ego-browser')
  })

  it('apply degrades without throwing when the host provides no react', () => {
    const { ctx, registrations, disposed } = makeFakeCtx(undefined)
    expect(() => adapter.apply(ctx)).not.toThrow()
    expect(registrations).toHaveLength(0)
    expect(disposed).toHaveLength(0)
  })

  it('a second apply call can be disposed independently (hot reload)', () => {
    const fakeReact = {
      createElement: (...args: unknown[]) => ({ $$typeof: Symbol.for('react.element'), args }),
    }
    const first = makeFakeCtx(fakeReact)
    const second = makeFakeCtx(fakeReact)

    const disposeFirst = adapter.apply(first.ctx)
    const disposeSecond = adapter.apply(second.ctx)
    expect(first.registrations).toHaveLength(1)
    expect(second.registrations).toHaveLength(1)

    disposeFirst()
    expect(first.disposed).toContain('ego-browser')
    expect(second.disposed).toHaveLength(0)

    disposeSecond()
    expect(second.disposed).toContain('ego-browser')
  })
})
