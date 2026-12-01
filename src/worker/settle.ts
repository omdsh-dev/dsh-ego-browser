/**
 * Trailing debounce per key: `schedule(key)` (re)starts that key's timer, and `run(key)` fires
 * once, `delayMs` after the last `schedule(key)`. Keys are independent.
 *
 * The work is best effort: a rejection is swallowed, and the timers are unref'd so a pending run
 * never keeps the process alive.
 */
export interface Settler {
  schedule(key: string): void
  /** Drop every pending run (the thing they were going to refresh is gone). */
  cancelAll(): void
  /** Number of keys with a run still waiting. */
  pending(): number
}

export function createSettler(delayMs: number, run: (key: string) => void | Promise<void>): Settler {
  const timers = new Map<string, NodeJS.Timeout>()
  return {
    schedule(key) {
      const previous = timers.get(key)
      if (previous) clearTimeout(previous)
      const timer = setTimeout(() => {
        timers.delete(key)
        void Promise.resolve().then(() => run(key)).catch(() => { /* best effort */ })
      }, delayMs)
      timer.unref?.()
      timers.set(key, timer)
    },
    cancelAll() {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    },
    pending: () => timers.size,
  }
}
