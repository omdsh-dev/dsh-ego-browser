import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGE_VIEWPORT_EXPRESSION, TargetNotFoundError, ViewportFitRegistry, parsePageViewport, type PageViewport, type ViewportFitCdp } from "../src/worker/viewport-fit.ts";

interface Call { method: string; params: unknown; sessionId?: string }

/**
 * A scripted browser: it knows which pages exist, hands out sessions, and
 * answers a command sent to a detached session the way Chrome does.
 */
function fakeBrowser(pages: string[]) {
  const calls: Call[] = [];
  const handlers = new Map<string, Set<(params: unknown, sessionId?: string) => void>>();
  const live = new Set<string>();
  let nextSession = 0;
  const failures = new Map<string, Error[]>();
  const failNext = (method: string, error: Error): void => {
    failures.set(method, [...(failures.get(method) ?? []), error]);
  };
  const cdp: ViewportFitCdp = {
    async call(method, params, sessionId) {
      calls.push({ method, params, sessionId });
      const queued = failures.get(method);
      if (queued && queued.length > 0) throw queued.shift()!;
      if (method === "Target.attachToTarget") {
        const { targetId } = params as { targetId: string };
        if (!pages.includes(targetId)) throw new Error("No target with given id found");
        const id = "S" + ++nextSession;
        live.add(id);
        return { sessionId: id };
      }
      if (method === "Target.detachFromTarget") {
        const { sessionId: id } = params as { sessionId: string };
        if (!live.delete(id)) throw new Error("No session with given id");
        return {};
      }
      if (sessionId !== undefined && !live.has(sessionId)) throw new Error("Session with given id not found.");
      return {};
    },
    on(method, handler) {
      if (!handlers.has(method)) handlers.set(method, new Set());
      handlers.get(method)!.add(handler);
      return () => { handlers.get(method)?.delete(handler); };
    },
  };
  return {
    cdp,
    calls,
    live,
    failNext,
    listenerCount: () => [...handlers.values()].reduce((sum, set) => sum + set.size, 0),
    emit(method: string, params: unknown) { for (const handler of handlers.get(method) ?? []) handler(params); },
    /** Chrome tearing the session down on its own (the override dies with it). */
    killSession(id: string) { live.delete(id); },
    methods: () => calls.map((call) => call.method),
  };
}

describe("ViewportFitRegistry.apply", () => {
  it("attaches one flat session and parks the override on it", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    const fit = await registry.apply("T1", 400, 700, 2);
    expect(fit).toEqual({ width: 400, height: 700, deviceScaleFactor: 2 });
    expect(b.calls).toEqual([
      { method: "Target.attachToTarget", params: { targetId: "T1", flatten: true }, sessionId: undefined },
      { method: "Emulation.setDeviceMetricsOverride", params: { width: 400, height: 700, deviceScaleFactor: 2, mobile: false }, sessionId: "S1" },
    ]);
    expect(registry.get("T1")).toEqual({ width: 400, height: 700, deviceScaleFactor: 2 });
    // The session stays attached: detaching would end the override.
    expect(b.live.has("S1")).toBe(true);
  });

  it("clamps the size and the pixel ratio, and defaults the ratio to 1", async () => {
    const b = fakeBrowser(["T1", "T2"]);
    const registry = new ViewportFitRegistry(b.cdp);
    expect(await registry.apply("T1", 10, 99999, 9)).toEqual({ width: 240, height: 2160, deviceScaleFactor: 3 });
    expect(await registry.apply("T2", 400, 700)).toEqual({ width: 400, height: 700, deviceScaleFactor: 1 });
    expect(b.calls.filter((c) => c.method === "Emulation.setDeviceMetricsOverride").map((c) => c.params)).toEqual([
      { width: 240, height: 2160, deviceScaleFactor: 3, mobile: false },
      { width: 400, height: 700, deviceScaleFactor: 1, mobile: false },
    ]);
  });

  it("re-applying resizes in place on the same session", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 2);
    await registry.apply("T1", 320, 560, 2);
    expect(b.methods().filter((m) => m === "Target.attachToTarget")).toHaveLength(1);
    expect(b.calls.at(-1)).toEqual({
      method: "Emulation.setDeviceMetricsOverride",
      params: { width: 320, height: 560, deviceScaleFactor: 2, mobile: false },
      sessionId: "S1",
    });
    expect(registry.get("T1")).toEqual({ width: 320, height: 560, deviceScaleFactor: 2 });
  });

  it("reports a page that does not exist as TargetNotFoundError and keeps no state", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await expect(registry.apply("ghost", 400, 700)).rejects.toBeInstanceOf(TargetNotFoundError);
    expect(registry.get("ghost")).toBeNull();
    expect(registry.fittedTargetIds()).toEqual([]);
  });

  it("detaches the session again when the override itself is refused, then rethrows", async () => {
    const b = fakeBrowser(["T1"]);
    b.failNext("Emulation.setDeviceMetricsOverride", new Error("Invalid parameters"));
    const registry = new ViewportFitRegistry(b.cdp);
    await expect(registry.apply("T1", 400, 700)).rejects.toThrow("Invalid parameters");
    expect(b.live.size).toBe(0);
    expect(registry.get("T1")).toBeNull();
  });

  it("starts over on a fresh session when the parked one vanished", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700);
    b.killSession("S1");
    const fit = await registry.apply("T1", 360, 640);
    expect(fit).toEqual({ width: 360, height: 640, deviceScaleFactor: 1 });
    expect(b.methods().filter((m) => m === "Target.attachToTarget")).toHaveLength(2);
    expect(b.calls.at(-1)?.sessionId).toBe("S2");
  });

  it("surfaces any other CDP failure instead of swallowing it", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700);
    b.failNext("Emulation.setDeviceMetricsOverride", new Error("CDP Emulation.setDeviceMetricsOverride timed out after 6000ms"));
    await expect(registry.apply("T1", 320, 560)).rejects.toThrow("timed out");
    // The earlier fit is still the truth.
    expect(registry.get("T1")).toEqual({ width: 400, height: 700, deviceScaleFactor: 1 });
  });

  it("serialises concurrent applies per page: one attach, last write wins, a failure does not poison the queue", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    b.failNext("Emulation.setDeviceMetricsOverride", new Error("boom"));
    const first = registry.apply("T1", 300, 500);
    const second = registry.apply("T1", 320, 560);
    const third = registry.apply("T1", 340, 600);
    await expect(first).rejects.toThrow("boom");
    expect(await second).toEqual({ width: 320, height: 560, deviceScaleFactor: 1 });
    expect(await third).toEqual({ width: 340, height: 600, deviceScaleFactor: 1 });
    // The failed first call detached its session; the second attached the one that stuck.
    expect(b.methods().filter((m) => m === "Target.attachToTarget")).toHaveLength(2);
    expect(registry.get("T1")).toEqual({ width: 340, height: 600, deviceScaleFactor: 1 });
    expect(b.live.size).toBe(1);
  });
});

describe("ViewportFitRegistry.clear", () => {
  it("clears the override, detaches the session and forgets the page", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 2);
    b.calls.length = 0;
    expect(await registry.clear("T1")).toBe(true);
    expect(b.calls.map((c) => [c.method, c.sessionId])).toEqual([
      ["Emulation.clearDeviceMetricsOverride", "S1"],
      ["Target.detachFromTarget", undefined],
    ]);
    expect(b.calls[1]!.params).toEqual({ sessionId: "S1" });
    expect(b.live.size).toBe(0);
    expect(registry.get("T1")).toBeNull();
  });

  it("is idempotent: clearing a page that holds no override sends nothing", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    expect(await registry.clear("T1")).toBe(false);
    expect(b.calls).toEqual([]);
  });

  it("still finishes when the session is already gone", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700);
    b.killSession("S1");
    expect(await registry.clear("T1")).toBe(true);
    expect(registry.get("T1")).toBeNull();
  });

  it("keeps the entry when the detach fails for real, so a retry can finish the job", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700);
    b.failNext("Target.detachFromTarget", new Error("CDP Target.detachFromTarget timed out after 6000ms"));
    await expect(registry.clear("T1")).rejects.toThrow("timed out");
    expect(registry.get("T1")).not.toBeNull();
    expect(await registry.clear("T1")).toBe(true);
    expect(registry.get("T1")).toBeNull();
  });

  it("clearAll clears every fitted page and counts them", async () => {
    const b = fakeBrowser(["T1", "T2", "T3"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700);
    await registry.apply("T2", 400, 700);
    expect(await registry.clearAll()).toBe(2);
    expect(registry.fittedTargetIds()).toEqual([]);
    expect(b.live.size).toBe(0);
  });
});

describe("ViewportFitRegistry.exclusive", () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const gate = () => {
    let open!: () => void;
    const closed = new Promise<void>((resolve) => { open = resolve; });
    return { closed, open };
  };

  it("hands the task the session that holds the fit and the pixel ratio it emulates", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 2);
    await expect(registry.exclusive("T1", async (holder) => holder)).resolves.toEqual({ sessionId: "S1", deviceScaleFactor: 2 });
  });

  it("hands over nothing for a page without a fit, and sends no CDP traffic of its own", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await expect(registry.exclusive("T1", async (holder) => holder)).resolves.toBeUndefined();
    expect(b.calls).toEqual([]);
  });

  it("reports the clamped pixel ratio, the one the page really emulates", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 9);
    await expect(registry.exclusive("T1", async (holder) => holder?.deviceScaleFactor)).resolves.toBe(3);
  });

  it("never overlaps an apply or a clear for the same page: both wait for the running task", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 1);
    const order: string[] = [];
    const g = gate();
    const running = registry.exclusive("T1", async () => { order.push("shot:start"); await g.closed; order.push("shot:end"); });
    const resizing = registry.apply("T1", 360, 640, 1).then(() => order.push("apply:done"));
    const clearing = registry.clear("T1").then(() => order.push("clear:done"));
    await tick();
    expect(order).toEqual(["shot:start"]);
    // Only the first apply has reached the browser; the resize and the clear are still queued.
    expect(b.methods().filter((method) => method === "Emulation.setDeviceMetricsOverride")).toHaveLength(1);
    expect(b.methods()).not.toContain("Emulation.clearDeviceMetricsOverride");
    g.open();
    await Promise.all([running, resizing, clearing]);
    expect(order).toEqual(["shot:start", "shot:end", "apply:done", "clear:done"]);
  });

  it("a task queued behind an apply sees the fit that apply made", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    const applying = registry.apply("T1", 400, 700, 2);
    const seen = registry.exclusive("T1", async (holder) => holder);
    await applying;
    await expect(seen).resolves.toEqual({ sessionId: "S1", deviceScaleFactor: 2 });
  });

  it("a task queued behind a clear sees no fit", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 2);
    const clearing = registry.clear("T1");
    const seen = registry.exclusive("T1", async (holder) => holder);
    await clearing;
    await expect(seen).resolves.toBeUndefined();
  });

  it("serialises tasks of one page in call order, and lets other pages run side by side", async () => {
    const b = fakeBrowser(["T1", "T2"]);
    const registry = new ViewportFitRegistry(b.cdp);
    const order: string[] = [];
    const g1 = gate();
    const g2 = gate();
    const first = registry.exclusive("T1", async () => { order.push("T1:a:start"); await g1.closed; order.push("T1:a:end"); });
    const second = registry.exclusive("T1", async () => { order.push("T1:b:start"); order.push("T1:b:end"); });
    const other = registry.exclusive("T2", async () => { order.push("T2:start"); await g2.closed; order.push("T2:end"); });
    await tick();
    // T2 is not held up by T1, and T1's second task waits for its first.
    expect(order).toEqual(["T1:a:start", "T2:start"]);
    g1.open();
    await first;
    await second;
    expect(order).toEqual(["T1:a:start", "T2:start", "T1:a:end", "T1:b:start", "T1:b:end"]);
    g2.open();
    await other;
  });

  it("passes the task's result and its failure to the caller, and a failure does not poison the queue", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await expect(registry.exclusive("T1", async () => "picture")).resolves.toBe("picture");
    const boom = new Error("screenshot failed");
    const failing = registry.exclusive("T1", async () => { throw boom; });
    const after = registry.apply("T1", 400, 700);
    await expect(failing).rejects.toBe(boom);
    await expect(after).resolves.toEqual({ width: 400, height: 700, deviceScaleFactor: 1 });
  });
});

describe("ViewportFitRegistry.repair", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });

  const sets = (b: ReturnType<typeof fakeBrowser>) => b.calls.filter((call) => call.method === "Emulation.setDeviceMetricsOverride");
  /** A page whose reported viewport is scripted: each page answers with the next entry, repeating the last. */
  const pages = (script: Record<string, Array<PageViewport | null | Error>>) => {
    const asked: string[] = [];
    const measure = async (targetId: string): Promise<PageViewport | null> => {
      asked.push(targetId);
      const queue = script[targetId] ?? [];
      const next = queue.length > 1 ? queue.shift()! : queue[0];
      if (next instanceof Error) throw next;
      return next ?? null;
    };
    return { measure, asked };
  };
  const fitted: PageViewport = { width: 400, height: 700, deviceScaleFactor: 2 };
  /** Run repair to completion, stepping through its post-repair verification delay. */
  const run = async (registry: ViewportFitRegistry, measure: (targetId: string) => Promise<PageViewport | null>) => {
    const pending = registry.repair(measure);
    await vi.advanceTimersByTimeAsync(500);
    return pending;
  };

  it("leaves a page alone while it still matches its fit", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 2);
    const before = b.calls.length;
    const { measure, asked } = pages({ T1: [fitted] });
    expect(await run(registry, measure)).toEqual([]);
    expect(asked).toEqual(["T1"]);
    expect(b.calls).toHaveLength(before);
  });

  it("tolerates float noise in the reported pixel ratio", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 1.5);
    const { measure } = pages({ T1: [{ width: 400, height: 700, deviceScaleFactor: 1.5000000001 }] });
    expect(await run(registry, measure)).toEqual([]);
    expect(sets(b)).toHaveLength(1);
  });

  it("repairs a fit that lost its pixel ratio: a size one pixel off first, the real one right after, both on the holder", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 2);
    // A foreign clipped screenshot left the size but dropped the ratio; once repaired the page matches again.
    const { measure } = pages({ T1: [{ width: 400, height: 700, deviceScaleFactor: 1 }, fitted] });
    expect(await run(registry, measure)).toEqual(["T1"]);
    expect(sets(b).slice(1)).toEqual([
      { method: "Emulation.setDeviceMetricsOverride", params: { width: 401, height: 700, deviceScaleFactor: 2, mobile: false }, sessionId: "S1" },
      { method: "Emulation.setDeviceMetricsOverride", params: { width: 400, height: 700, deviceScaleFactor: 2, mobile: false }, sessionId: "S1" },
    ]);
    // The fit is intact: still reported, still on the same session, still clearable.
    expect(registry.get("T1")).toEqual({ width: 400, height: 700, deviceScaleFactor: 2 });
    expect(await registry.clear("T1")).toBe(true);
  });

  it("repairs a fit that went altogether (the page is back at its natural size)", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 2);
    const { measure } = pages({ T1: [{ width: 1280, height: 813, deviceScaleFactor: 1 }, fitted] });
    expect(await run(registry, measure)).toEqual(["T1"]);
    expect(sets(b)).toHaveLength(3);
  });

  it("nudges the other way when the fit is already as wide as it can be", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 3840, 1000, 1);
    const wide: PageViewport = { width: 3840, height: 1000, deviceScaleFactor: 1 };
    const { measure } = pages({ T1: [{ ...wide, deviceScaleFactor: 2 }, wide] });
    expect(await run(registry, measure)).toEqual(["T1"]);
    expect(sets(b).slice(1).map((call) => (call.params as { width: number }).width)).toEqual([3839, 3840]);
  });

  it("only touches the pages that drifted", async () => {
    const b = fakeBrowser(["T1", "T2"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 2);
    await registry.apply("T2", 320, 560, 1);
    const { measure } = pages({
      T1: [fitted],
      T2: [{ width: 1280, height: 813, deviceScaleFactor: 1 }, { width: 320, height: 560, deviceScaleFactor: 1 }],
    });
    expect(await run(registry, measure)).toEqual(["T2"]);
    expect(sets(b).filter((call) => call.sessionId === "S1")).toHaveLength(1);
    expect(sets(b).filter((call) => call.sessionId === "S2")).toHaveLength(3);
  });

  it("leaves a page it cannot read alone, whether the read answers null or fails", async () => {
    const b = fakeBrowser(["T1", "T2"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 2);
    await registry.apply("T2", 400, 700, 2);
    const before = b.calls.length;
    const { measure } = pages({ T1: [null], T2: [new Error("Runtime.evaluate timed out")] });
    expect(await run(registry, measure)).toEqual([]);
    expect(b.calls).toHaveLength(before);
    expect(registry.fittedTargetIds().sort()).toEqual(["T1", "T2"]);
  });

  it("backs off from a page whose metrics something else keeps rewriting, tries again after a while, and a new apply starts over", async () => {
    const b = fakeBrowser(["T1"]);
    let clock = 1_000_000;
    const registry = new ViewportFitRegistry(b.cdp, () => clock);
    await registry.apply("T1", 400, 700, 2);
    // innerWidth redefined by the page, a browser zoom...: it never reads as the fit, repaired or not.
    const stubborn: PageViewport = { width: 500, height: 700, deviceScaleFactor: 2 };
    const { measure, asked } = pages({ T1: [stubborn] });
    expect(await run(registry, measure)).toEqual(["T1"]);
    expect(sets(b)).toHaveLength(3);
    // Backing off: no further reads, no further sets, but the fit itself stays.
    asked.length = 0;
    clock += 29_000;
    expect(await run(registry, measure)).toEqual([]);
    expect(asked).toEqual([]);
    expect(sets(b)).toHaveLength(3);
    expect(registry.get("T1")).toEqual(fitted);
    // After the back-off the page gets another try (and, still stubborn, another back-off).
    clock += 2_000;
    expect(await run(registry, measure)).toEqual(["T1"]);
    expect(sets(b)).toHaveLength(5);
    clock += 1_000;
    expect(await run(registry, measure)).toEqual([]);
    // A new apply (the panel resized) starts over at once.
    await registry.apply("T1", 400, 700, 2);
    expect(await run(registry, measure)).toEqual(["T1"]);
  });

  it("forgets a fit whose parked session vanished instead of failing", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 2);
    b.failNext("Emulation.setDeviceMetricsOverride", new Error("Session with given id not found."));
    const { measure } = pages({ T1: [{ width: 1280, height: 813, deviceScaleFactor: 1 }] });
    expect(await run(registry, measure)).toEqual([]);
    expect(registry.get("T1")).toBeNull();
  });

  it("keeps going when one page fails for another reason", async () => {
    const b = fakeBrowser(["T1", "T2"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 2);
    await registry.apply("T2", 400, 700, 2);
    b.failNext("Emulation.setDeviceMetricsOverride", new Error("CDP timed out"));
    const drifted = { width: 1280, height: 813, deviceScaleFactor: 1 };
    const { measure } = pages({ T1: [drifted, fitted], T2: [drifted, fitted] });
    // T1 hits the failure; T2 is still repaired.
    expect(await run(registry, measure)).toEqual(["T2"]);
  });

  it("does nothing when nothing is fitted", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    const { measure, asked } = pages({});
    expect(await run(registry, measure)).toEqual([]);
    expect(asked).toEqual([]);
    expect(b.calls).toEqual([]);
  });

  it("queues behind a running apply, clear or exclusive task of the same page", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 2);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const running = registry.exclusive("T1", async () => { await gate; });
    const { measure, asked } = pages({ T1: [fitted] });
    const repairing = registry.repair(measure);
    await vi.advanceTimersByTimeAsync(500);
    expect(asked).toEqual([]);
    open();
    await running;
    await vi.advanceTimersByTimeAsync(500);
    await repairing;
    expect(asked).toEqual(["T1"]);
  });

  it("does not resurrect a fit that was cleared while the repair was queued", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700, 2);
    const { measure, asked } = pages({ T1: [{ width: 1280, height: 813, deviceScaleFactor: 1 }] });
    const clearing = registry.clear("T1");
    const repairing = registry.repair(measure);
    await vi.advanceTimersByTimeAsync(500);
    await clearing;
    await repairing;
    expect(registry.get("T1")).toBeNull();
    expect(sets(b)).toHaveLength(1);
    expect(asked).toEqual([]);
  });
});

describe("ViewportFitRegistry.checkPicture", () => {
  const sets = (b: ReturnType<typeof fakeBrowser>) => b.calls.filter((call) => call.method === "Emulation.setDeviceMetricsOverride");
  const fit = { width: 430, height: 860, deviceScaleFactor: 2 };
  /** What a hidden-and-shown tab screencasts: the window's size, with the fitted page in its corner. */
  const windowSized = { width: 1198, height: 726 };
  const fitSized = { width: 430, height: 860 };
  /** Wait for whatever the registry queued for the page (a re-sent fit): the probe takes its turn behind it. */
  const drain = (registry: ViewportFitRegistry) => registry.exclusive("T1", async () => undefined);
  /** A fitted page whose apply is old news, on a clock the test moves. */
  const setup = async (onRepaired?: (targetId: string) => void) => {
    const b = fakeBrowser(["T1"]);
    const clock = { now: 1_000_000 };
    const registry = new ViewportFitRegistry(b.cdp, () => clock.now, onRepaired);
    await registry.apply("T1", fit.width, fit.height, fit.deviceScaleFactor);
    clock.now += 5_000;
    return { b, clock, registry };
  };

  it("shows everything for a page without a fit and sends nothing", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    expect(registry.checkPicture("T1", windowSized)).toBe("show");
    await drain(registry);
    expect(b.calls).toEqual([]);
  });

  it("shows a picture of the fit's size, however a fractional browser scale rounds it, and sends nothing", async () => {
    const { b, registry } = await setup();
    expect(registry.checkPicture("T1", fitSized)).toBe("show");
    expect(registry.checkPicture("T1", { width: 430.0004, height: 859.9998 })).toBe("show");
    // What Chrome reports at a scale of 1.25 for pages fitted at 430x860 and 333x777: up to 1/1.25 off.
    expect(registry.checkPicture("T1", { width: 430.3999938964844, height: 860 })).toBe("show");
    expect(registry.checkPicture("T1", { width: 431.2, height: 860.8 })).toBe("show");
    await drain(registry);
    expect(sets(b)).toHaveLength(1);
  });

  it("tells the window's size from the fit's, whatever the shape of either", async () => {
    const wide = await setup();
    expect(wide.registry.checkPicture("T1", { width: 1198, height: 726 })).toBe("hold");
    const tall = await setup();
    expect(tall.registry.checkPicture("T1", { width: 430, height: 726 })).toBe("hold");
    const narrow = await setup();
    expect(narrow.registry.checkPicture("T1", { width: 1198, height: 860 })).toBe("hold");
  });

  it("re-sends the fit when a picture comes out at the window's size, and holds that picture back", async () => {
    const repaired: string[] = [];
    const { b, registry } = await setup((targetId) => repaired.push(targetId));
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    await drain(registry);
    // The same nudge repair uses: a size one pixel off first, the real one right after, both on the holder.
    expect(sets(b).slice(1)).toEqual([
      { method: "Emulation.setDeviceMetricsOverride", params: { width: 431, height: 860, deviceScaleFactor: 2, mobile: false }, sessionId: "S1" },
      { method: "Emulation.setDeviceMetricsOverride", params: { width: 430, height: 860, deviceScaleFactor: 2, mobile: false }, sessionId: "S1" },
    ]);
    expect(repaired).toEqual(["T1"]);
    expect(registry.get("T1")).toEqual(fit);
  });

  it("holds the stale pictures that arrive while it works, and re-sends once", async () => {
    const { b, registry } = await setup();
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    await drain(registry);
    expect(sets(b)).toHaveLength(3);
  });

  it("shows pictures again once they match, and repairs a later loss all over again", async () => {
    const { b, clock, registry } = await setup();
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    await drain(registry);
    expect(registry.checkPicture("T1", fitSized)).toBe("show");
    clock.now += 10_000;
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    await drain(registry);
    expect(sets(b)).toHaveLength(5);
  });

  it("expects pictures of the old size right after an apply: it neither holds nor re-sends", async () => {
    const b = fakeBrowser(["T1"]);
    const clock = { now: 1_000_000 };
    const registry = new ViewportFitRegistry(b.cdp, () => clock.now);
    await registry.apply("T1", fit.width, fit.height, fit.deviceScaleFactor);
    clock.now += 700;
    expect(registry.checkPicture("T1", windowSized)).toBe("show");
    await drain(registry);
    expect(sets(b)).toHaveLength(1);
    clock.now += 200;
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    await drain(registry);
    expect(sets(b)).toHaveLength(3);
  });

  it("stops holding when the pictures do not come back, and leaves the page alone for a while", async () => {
    const { b, clock, registry } = await setup();
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    clock.now += 1_000;
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    // Past the hold limit the panel gets the pictures it is sent: it must never go blank over this.
    clock.now += 600;
    expect(registry.checkPicture("T1", windowSized)).toBe("show");
    await drain(registry);
    expect(sets(b)).toHaveLength(3);
    // Backing off: no further re-sends.
    clock.now += 29_000;
    expect(registry.checkPicture("T1", windowSized)).toBe("show");
    await drain(registry);
    expect(sets(b)).toHaveLength(3);
    // After the back-off the page gets another try.
    clock.now += 2_000;
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    await drain(registry);
    expect(sets(b)).toHaveLength(5);
  });

  it("starts over on a new apply, however the last repair ended", async () => {
    const { clock, registry } = await setup();
    registry.checkPicture("T1", windowSized);
    clock.now += 1_600;
    expect(registry.checkPicture("T1", windowSized)).toBe("show");
    await registry.apply("T1", fit.width, fit.height, fit.deviceScaleFactor);
    clock.now += 1_000;
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
  });

  it("forgets a fit whose parked session vanished instead of failing, and shows pictures from then on", async () => {
    const repaired: string[] = [];
    const { b, registry } = await setup((targetId) => repaired.push(targetId));
    b.failNext("Emulation.setDeviceMetricsOverride", new Error("Session with given id not found."));
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    await drain(registry);
    expect(registry.get("T1")).toBeNull();
    expect(repaired).toEqual([]);
    expect(registry.checkPicture("T1", windowSized)).toBe("show");
  });

  it("keeps the fit and says nothing when the re-send fails for another reason", async () => {
    const repaired: string[] = [];
    const { b, clock, registry } = await setup((targetId) => repaired.push(targetId));
    b.failNext("Emulation.setDeviceMetricsOverride", new Error("CDP timed out"));
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    await drain(registry);
    expect(repaired).toEqual([]);
    expect(registry.get("T1")).toEqual(fit);
    // The hold limit still ends it.
    clock.now += 1_600;
    expect(registry.checkPicture("T1", windowSized)).toBe("show");
  });

  it("does not resurrect a fit that was cleared before the re-send got its turn", async () => {
    const repaired: string[] = [];
    const { b, registry } = await setup((targetId) => repaired.push(targetId));
    const clearing = registry.clear("T1");
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    await clearing;
    await drain(registry);
    expect(registry.get("T1")).toBeNull();
    expect(sets(b)).toHaveLength(1);
    expect(repaired).toEqual([]);
  });

  it("queues the re-send behind an apply that is still running", async () => {
    const { b, registry } = await setup();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const running = registry.exclusive("T1", async () => { await gate; });
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    await Promise.resolve();
    expect(sets(b)).toHaveLength(1);
    open();
    await running;
    await drain(registry);
    expect(sets(b)).toHaveLength(3);
  });

  it("is not thrown off by a callback that fails", async () => {
    const { registry } = await setup(() => { throw new Error("boom"); });
    expect(registry.checkPicture("T1", windowSized)).toBe("hold");
    await expect(drain(registry)).resolves.toBeUndefined();
  });
});

describe("parsePageViewport", () => {
  it("reads the three numbers PAGE_VIEWPORT_EXPRESSION produces", () => {
    expect(PAGE_VIEWPORT_EXPRESSION).toBe("[innerWidth, innerHeight, devicePixelRatio]");
    expect(parsePageViewport([400, 700, 2])).toEqual({ width: 400, height: 700, deviceScaleFactor: 2 });
    expect(parsePageViewport([1280, 813, 1.25])).toEqual({ width: 1280, height: 813, deviceScaleFactor: 1.25 });
  });

  it("answers null for anything else", () => {
    for (const value of [undefined, null, "400x700", {}, [], [400, 700], [400, 700, 2, 1], [400, "700", 2], [NaN, 700, 2], [400, Infinity, 2], [0, 700, 2], [400, -1, 2], [400, 700, 0]]) {
      expect(parsePageViewport(value)).toBeNull();
    }
  });
});

describe("ViewportFitRegistry lifecycle", () => {
  it("drops the fit when Chrome detaches the session on its own", async () => {
    const b = fakeBrowser(["T1", "T2"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700);
    await registry.apply("T2", 400, 700);
    b.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "T1" });
    expect(registry.get("T1")).toBeNull();
    expect(registry.get("T2")).not.toBeNull();
  });

  it("drops the fit when the page is destroyed", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700);
    b.emit("Target.targetDestroyed", { targetId: "T1" });
    expect(registry.get("T1")).toBeNull();
  });

  it("ignores malformed events instead of throwing", () => {
    const b = fakeBrowser([]);
    new ViewportFitRegistry(b.cdp);
    expect(() => {
      b.emit("Target.detachedFromTarget", undefined);
      b.emit("Target.detachedFromTarget", { sessionId: 7 });
      b.emit("Target.targetDestroyed", {});
    }).not.toThrow();
  });

  it("prunes fits of pages that no longer exist, but never a fresh one", async () => {
    let now = 1_000_000;
    const b = fakeBrowser(["T1", "T2"]);
    const registry = new ViewportFitRegistry(b.cdp, () => now);
    await registry.apply("T1", 400, 700);
    now += 60_000;
    await registry.apply("T2", 400, 700);
    // T1 is old and not listed -> dropped and detached; T2 is not listed either but was applied a moment ago.
    registry.prune([]);
    expect(registry.fittedTargetIds()).toEqual(["T2"]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(b.calls.at(-1)).toEqual({ method: "Target.detachFromTarget", params: { sessionId: "S1" }, sessionId: undefined });
    registry.prune(["T2"]);
    expect(registry.fittedTargetIds()).toEqual(["T2"]);
  });

  it("dispose unsubscribes and forgets everything without CDP traffic", async () => {
    const b = fakeBrowser(["T1"]);
    const registry = new ViewportFitRegistry(b.cdp);
    await registry.apply("T1", 400, 700);
    const before = b.calls.length;
    expect(b.listenerCount()).toBe(2);
    registry.dispose();
    expect(b.listenerCount()).toBe(0);
    expect(registry.get("T1")).toBeNull();
    expect(b.calls).toHaveLength(before);
  });
});
