import { describe, it, expect, vi, afterEach } from "vitest";
import { FitIdleGuard, fitIdleClearMs, isPanelConsumerRequest } from "../src/worker/fit-idle.ts";

/**
 * The abandoned-fit safety net (ego-cast-worker's 1 s metadata tick).
 * The production threshold comes from EGO_CAST_FIT_IDLE_MS (fitIdleClearMs);
 * the guard is constructed with a short window here, which is exactly what that
 * hook lets a real worker be started with.
 */

const previousIdle = process.env.EGO_CAST_FIT_IDLE_MS;
afterEach(() => {
  if (previousIdle === undefined) delete process.env.EGO_CAST_FIT_IDLE_MS;
  else process.env.EGO_CAST_FIT_IDLE_MS = previousIdle;
});

describe("what proves a panel is attached (issue #117 abandoned fit)", () => {
  it("panel-owned paths are consumer activity", () => {
    expect(isPanelConsumerRequest("GET", "/api/stream")).toBe(true);
    expect(isPanelConsumerRequest("GET", "/api/spaces")).toBe(true);
    expect(isPanelConsumerRequest("POST", "/api/viewport")).toBe(true); // apply AND clear
    expect(isPanelConsumerRequest("POST", "/api/watch/start")).toBe(true);
    expect(isPanelConsumerRequest("POST", "/api/watch/switch")).toBe(true);
    expect(isPanelConsumerRequest("POST", "/api/watch/stop")).toBe(true);
  });

  it("host-owned probes are NOT consumer activity, or the idle clear can never fire", () => {
    // The host probes /api/health before reusing the worker on EVERY ego_* call,
    // and pokes /api/viewport/repair after every agent script.
    expect(isPanelConsumerRequest("GET", "/api/health")).toBe(false);
    expect(isPanelConsumerRequest("POST", "/api/viewport/repair")).toBe(false);
    expect(isPanelConsumerRequest("GET", "/api/snapshot")).toBe(false);
    expect(isPanelConsumerRequest("POST", "/api/input")).toBe(false);
    expect(isPanelConsumerRequest("POST", "/api/config")).toBe(false);
    expect(isPanelConsumerRequest("GET", "/api/watch/status")).toBe(false);
    expect(isPanelConsumerRequest("POST", "/api/unknown")).toBe(false);
    expect(isPanelConsumerRequest("GET", "/api/unknown")).toBe(false);
  });
});

describe("EGO_CAST_FIT_IDLE_MS test hook", () => {
  it("shortens the idle window when set", () => {
    process.env.EGO_CAST_FIT_IDLE_MS = "120";
    expect(fitIdleClearMs()).toBe(120);
  });

  it("falls back to five minutes when unset, zero or negative", () => {
    for (const value of [undefined, "0", "-5", "not-a-number"]) {
      if (value === undefined) delete process.env.EGO_CAST_FIT_IDLE_MS;
      else process.env.EGO_CAST_FIT_IDLE_MS = value;
      expect(fitIdleClearMs()).toBe(5 * 60_000);
    }
  });
});

describe("FitIdleGuard", () => {
  /** A clock the test moves by hand, and a registry that records its clears. */
  function guardWith(fitted: string[], idleMs: number) {
    let t = 0;
    const clearAll = vi.fn(async () => { fitted.length = 0; });
    const guard = new FitIdleGuard(idleMs, { fittedCount: () => fitted.length, clearAll }, () => t);
    return { guard, clearAll, tick: (ms: number) => { t = ms; return guard.tick(); }, refresh: (ms: number) => { t = ms; guard.refresh(); } };
  }

  it("clears every fit once the idle window passed without consumer activity", async () => {
    const { clearAll, tick } = guardWith(["page-1", "page-2"], 100);
    await tick(50); // half the window
    expect(clearAll).not.toHaveBeenCalled();
    await tick(100); // exactly the window: still inside
    expect(clearAll).not.toHaveBeenCalled();
    await tick(101); // past it
    expect(clearAll).toHaveBeenCalledTimes(1);
  });

  it("a consumer refresh keeps a fit alive past the window", async () => {
    const { clearAll, tick, refresh } = guardWith(["page-1"], 100);
    await tick(80);
    refresh(80); // a panel request landed
    await tick(150); // 70 ms since the refresh: inside the window again
    expect(clearAll).not.toHaveBeenCalled();
    await tick(181); // 101 ms since the refresh
    expect(clearAll).toHaveBeenCalledTimes(1);
  });

  it("does nothing when no page is fitted (nothing to abandon)", async () => {
    const { clearAll, tick } = guardWith([], 100);
    await tick(10_000);
    expect(clearAll).not.toHaveBeenCalled();
  });

  it("does not overlap a clear that is still running", async () => {
    const fitted = ["page-1"];
    let calls = 0;
    let release!: () => void;
    const clearAll = vi.fn(() => {
      calls += 1;
      return calls === 1 ? new Promise<void>((resolve) => { release = resolve; }) : Promise.resolve();
    });
    let t = 0;
    const guard = new FitIdleGuard(100, { fittedCount: () => fitted.length, clearAll }, () => t);
    t = 200;
    const first = guard.tick(); // starts the clear; in flight
    await guard.tick(); // skipped: a clear is still running
    expect(clearAll).toHaveBeenCalledTimes(1);
    release();
    await first;
    await guard.tick(); // the in-flight flag was reset by finally and the window is still expired: clears again
    expect(clearAll).toHaveBeenCalledTimes(2);
  });

  it("a failed clear is retried on the next tick", async () => {
    const fitted = ["page-1"];
    const clearAll = vi.fn(async () => { throw new Error("CDP gone"); });
    let t = 0;
    const guard = new FitIdleGuard(100, { fittedCount: () => fitted.length, clearAll }, () => t);
    t = 200;
    await guard.tick(); // rejected internally, swallowed
    expect(clearAll).toHaveBeenCalledTimes(1);
    await guard.tick(); // the in-flight flag was reset: the guard tries again
    expect(clearAll).toHaveBeenCalledTimes(2);
  });
});
