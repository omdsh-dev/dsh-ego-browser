import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSettler } from '../src/worker/settle.ts'

describe('createSettler', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('runs once, a delay after the call', async () => {
    const run = vi.fn()
    const settler = createSettler(150, run)
    settler.schedule('a')
    await vi.advanceTimersByTimeAsync(149)
    expect(run).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith('a')
    await vi.advanceTimersByTimeAsync(1000)
    expect(run).toHaveBeenCalledTimes(1)
    expect(settler.pending()).toBe(0)
  })

  it('debounces a burst: one run, measured from the last call', async () => {
    const run = vi.fn()
    const settler = createSettler(150, run)
    settler.schedule('a')
    await vi.advanceTimersByTimeAsync(100)
    settler.schedule('a')
    await vi.advanceTimersByTimeAsync(100)
    settler.schedule('a')
    await vi.advanceTimersByTimeAsync(149)
    expect(run).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('keeps keys independent', async () => {
    const run = vi.fn()
    const settler = createSettler(150, run)
    settler.schedule('a')
    await vi.advanceTimersByTimeAsync(100)
    settler.schedule('b')
    expect(settler.pending()).toBe(2)
    await vi.advanceTimersByTimeAsync(50)
    expect(run.mock.calls).toEqual([['a']])
    await vi.advanceTimersByTimeAsync(100)
    expect(run.mock.calls).toEqual([['a'], ['b']])
  })

  it('can be scheduled again once it has run', async () => {
    const run = vi.fn()
    const settler = createSettler(50, run)
    settler.schedule('a')
    await vi.advanceTimersByTimeAsync(50)
    settler.schedule('a')
    await vi.advanceTimersByTimeAsync(50)
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('swallows a failing run, sync or async, and keeps working', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      let calls = 0
      const settler = createSettler(10, () => {
        calls += 1
        if (calls === 1) throw new Error('sync failure')
        if (calls === 2) return Promise.reject(new Error('async failure'))
      })
      for (let i = 0; i < 3; i += 1) {
        settler.schedule('a')
        await vi.advanceTimersByTimeAsync(10)
      }
      expect(calls).toBe(3)
      await vi.advanceTimersByTimeAsync(10)
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('cancelAll drops every pending run', async () => {
    const run = vi.fn()
    const settler = createSettler(150, run)
    settler.schedule('a')
    settler.schedule('b')
    settler.cancelAll()
    expect(settler.pending()).toBe(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(run).not.toHaveBeenCalled()
  })

  it('does not keep the process alive', () => {
    const settler = createSettler(60_000, () => undefined)
    const unref = vi.spyOn(globalThis, 'setTimeout')
    settler.schedule('a')
    const timer = unref.mock.results.at(-1)?.value as { hasRef?: () => boolean } | undefined
    expect(timer?.hasRef?.()).toBe(false)
    settler.cancelAll()
    unref.mockRestore()
  })
})
