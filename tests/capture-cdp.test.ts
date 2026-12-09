import { describe, it, expect } from "vitest";
import { CdpCaptureBackend, TargetSessions, type RunExclusive } from "../src/worker/capture-cdp.ts";
import type { FitHolder } from "../src/worker/viewport-fit.ts";
import type { CdpClient } from "../src/worker/cdp-client.ts";

class FakeCdp {
  handlers: Map<string, (params: any, sessionId?: string) => void>;
  calls: { method: string; params: any; sessionId?: string }[];
  constructor() { this.handlers = new Map(); this.calls = []; }
  on(method: string, handler: (params: any, sessionId?: string) => void) { this.handlers.set(method, handler); return () => this.handlers.delete(method); }
  async call(method: string, params: any, sessionId?: string) { this.calls.push({ method, params, sessionId }); return {}; }
  emit(method: string, params: any, sessionId?: string) { this.handlers.get(method)?.(params, sessionId); }
}

describe("CDP capture backend", () => {
  it("dispatches text, control keys, and modifiers", async () => {
    const calls: { targetId: string; method: string; params: any }[] = [];
    const sessions = { call: async (targetId: string, method: string, params: any) => calls.push({ targetId, method, params }) } as unknown as TargetSessions;
    await TargetSessions.prototype.sendInput.call(sessions, "target", { type: "insertText", text: "中文" });
    await TargetSessions.prototype.sendInput.call(sessions, "target", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 });
    await TargetSessions.prototype.sendInput.call(sessions, "target", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 });
    expect(calls.map((call) => call.method)).toEqual(["Input.insertText", "Input.dispatchKeyEvent", "Input.dispatchKeyEvent"]);
    expect(calls[0].params.text).toBe("中文");
    expect(calls[1].params.modifiers).toBe(2);
    expect(calls[1].params.windowsVirtualKeyCode).toBe(65);
  });

  it("ACKs with the frame id while routing on the flattened target session", async () => {
    const cdp = new FakeCdp();
    const session = { targetId: "target-1", sessionId: "target-session", viewportW: 800, viewportH: 600 };
    const sessions = { ensure: async () => session, get: () => session, updateViewport: async () => session } as unknown as TargetSessions;
    const frames: { data: string }[] = [];
    const backend = new CdpCaptureBackend({ cdp: cdp as unknown as CdpClient, sessions, getConfig: () => ({ cdpFps: 20, cdpQuality: 55, cdpMaxWidth: 960, cdpBackstopIntervalMs: 10000 }), onStatus: () => {}, onJpegFrame: (frame: { data: string }) => frames.push(frame) });
    await backend.start({ targetId: "target-1" });
    cdp.emit("Page.screencastFrame", { sessionId: 42, data: "jpeg", metadata: { visibleViewportWidth: 800, visibleViewportHeight: 600 } }, "target-session");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(cdp.calls.some((call) => call.method === "Page.screencastFrameAck" && call.params.sessionId === 42 && call.sessionId === "target-session")).toBeTruthy();
    expect(frames.at(-1)!.data).toBe("jpeg");
    await backend.stop();
  });

  it("stops the old target before starting a switched target", async () => {
    const cdp = new FakeCdp();
    const sessions = { ensure: async (targetId: string) => ({ targetId, sessionId: `session-${targetId}` }), get: () => null, updateViewport: async () => ({}) } as unknown as TargetSessions;
    const backend = new CdpCaptureBackend({ cdp: cdp as unknown as CdpClient, sessions, getConfig: () => ({ cdpFps: 20, cdpQuality: 55, cdpMaxWidth: 960, cdpBackstopIntervalMs: 10000 }), onStatus: () => {}, onJpegFrame: () => {} });
    await backend.start({ targetId: "a" });
    await backend.switchTarget({ targetId: "b" });
    expect(cdp.calls.filter((call) => call.method.includes("Screencast")).map((call) => [call.method, call.sessionId])).toEqual([["Page.startScreencast", "session-a"], ["Page.stopScreencast", "session-a"], ["Page.startScreencast", "session-b"]]);
    await backend.stop();
  });
});

describe("CDP capture backend: a picture of the watched page on demand", () => {
  const config = { cdpFps: 20, cdpQuality: 55, cdpMaxWidth: 960, cdpBackstopIntervalMs: 10000 };

  class ShotCdp extends FakeCdp {
    async call(method: string, params: any, sessionId?: string) {
      await super.call(method, params, sessionId);
      return method === "Page.captureScreenshot" ? { data: "pic" } : {};
    }
    shots() { return this.calls.filter((call) => call.method === "Page.captureScreenshot"); }
  }

  function watched(viewport: { viewportW: number; viewportH: number }, timers?: { fn: () => void; ms: number }[], runExclusive?: RunExclusive) {
    const cdp = new ShotCdp();
    const session = { targetId: "t", sessionId: "control", ...viewport };
    const sessions = { ensure: async () => session, get: () => session, updateViewport: async () => session } as unknown as TargetSessions;
    const frames: any[] = [];
    const backend = new CdpCaptureBackend({
      cdp: cdp as unknown as CdpClient, sessions, getConfig: () => config, onStatus: () => {}, onJpegFrame: (frame: any) => frames.push(frame),
      ...(timers ? { setTimer: ((fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length as unknown as NodeJS.Timeout; }) as any } : {}),
      ...(runExclusive ? { runExclusive } : {}),
    });
    return { cdp, backend, frames };
  }

  it("refresh() publishes one frame on the control session and advertises the page's CSS viewport", async () => {
    const { cdp, backend, frames } = watched({ viewportW: 800, viewportH: 600 });
    await backend.start({ targetId: "t" });
    await backend.refresh();
    expect(cdp.shots()).toEqual([{
      method: "Page.captureScreenshot",
      params: { format: "jpeg", quality: 55, captureBeyondViewport: false },
      sessionId: "control",
    }]);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ targetId: "t", data: "pic", vw: 800, vh: 600, backstop: true });
    await backend.stop();
  });

  it("clips only pages wider than maxWidth: a clipped screenshot rewrites the page's device emulation, so it is reserved for the width cap", async () => {
    // A page inside maxWidth is never clipped (a clipped screenshot with a scale other than 1
    // rewrites the page's device emulation and can leave it stuck); one wider than the cap is
    // clipped to honour it, mirroring /api/snapshot's thumbnails. An unknown viewport (0) is
    // not clipped either: there is nothing to clip against.
    for (const viewport of [{ viewportW: 400, viewportH: 700 }, { viewportW: 0, viewportH: 0 }]) {
      const { cdp, backend } = watched(viewport);
      await backend.start({ targetId: "t" });
      await backend.refresh();
      expect(cdp.shots()).toHaveLength(1);
      expect(cdp.shots()[0].params).not.toHaveProperty("clip");
      expect(cdp.shots()[0].sessionId).toBe("control");
      await backend.stop();
    }
  });

  it("clips a page wider than maxWidth to the cap, so the emitted frame honours maxWidth", async () => {
    const { cdp, backend, frames } = watched({ viewportW: 1920, viewportH: 1080 });
    await backend.start({ targetId: "t" }); // no maxWidth argument: the config ceiling 960 applies
    await backend.refresh();
    expect(cdp.shots()).toEqual([{
      method: "Page.captureScreenshot",
      params: { format: "jpeg", quality: 55, captureBeyondViewport: false, clip: { x: 0, y: 0, width: 1920, height: 1080, scale: 0.5 } },
      sessionId: "control",
    }]);
    // Output pixels: 1920 * 0.5 = 960 = maxWidth.
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ targetId: "t", data: "pic", vw: 1920, vh: 1080, backstop: true });
    await backend.stop();
  });

  it("refresh() does nothing when no page is being watched", async () => {
    const { cdp, backend, frames } = watched({ viewportW: 800, viewportH: 600 });
    await backend.refresh();
    await backend.start({ targetId: "t" });
    await backend.stop();
    await backend.refresh();
    expect(cdp.shots()).toEqual([]);
    expect(frames).toEqual([]);
  });

  it("refresh() rejects when the screenshot fails, so the caller decides what a missed picture costs", async () => {
    const { cdp, backend, frames } = watched({ viewportW: 800, viewportH: 600 });
    await backend.start({ targetId: "t" });
    cdp.call = async (method: string) => { if (method === "Page.captureScreenshot") throw new Error("target closed"); return {}; };
    await expect(backend.refresh()).rejects.toThrow("target closed");
    expect(frames).toEqual([]);
    await backend.stop();
  });

  it("publishes nothing when the screenshot comes back empty", async () => {
    const { cdp, backend, frames } = watched({ viewportW: 800, viewportH: 600 });
    await backend.start({ targetId: "t" });
    cdp.call = async () => ({});
    await backend.refresh();
    expect(frames).toEqual([]);
    await backend.stop();
  });

  it("the idle backstop takes the same unclipped picture as refresh()", async () => {
    const timers: { fn: () => void; ms: number }[] = [];
    const { cdp, backend, frames } = watched({ viewportW: 400, viewportH: 700 }, timers);
    await backend.start({ targetId: "t" });
    const backstop = timers.filter((timer) => timer.ms === config.cdpBackstopIntervalMs).at(-1);
    expect(backstop).toBeDefined();
    // No frame has ever arrived (lastFrameAt 0), so the page counts as idle and the backstop fires.
    await (backstop!.fn as () => Promise<void>)();
    expect(cdp.shots()).toEqual([{
      method: "Page.captureScreenshot",
      params: { format: "jpeg", quality: 55, captureBeyondViewport: false },
      sessionId: "control",
    }]);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ vw: 400, vh: 700, backstop: true });
    await backend.stop();
  });

  it("the backstop stays quiet while frames are flowing", async () => {
    const timers: { fn: () => void; ms: number }[] = [];
    const { cdp, backend } = watched({ viewportW: 400, viewportH: 700 }, timers);
    await backend.start({ targetId: "t" });
    cdp.emit("Page.screencastFrame", { sessionId: 1, data: "jpeg", metadata: { visibleViewportWidth: 400, visibleViewportHeight: 700 } }, "control");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const backstop = timers.filter((timer) => timer.ms === config.cdpBackstopIntervalMs).at(-1);
    await (backstop!.fn as () => Promise<void>)();
    expect(cdp.shots()).toEqual([]);
    await backend.stop();
  });

  // The picture queues with the page's other emulation-sensitive work (thumbnails, fit apply/clear): a plain
  // screenshot started while a clipped one of the same session is running writes the clipped one's temporary
  // emulation back when it ends, which undoes a fit applied in between.
  describe("queued with the page's other emulation work", () => {
    /** A runExclusive that records what it is asked to run, and holds each task until released (with the holder the worker's wiring would hand over). */
    function gate() {
      const asked: string[] = [];
      const releases: Array<(holder?: FitHolder) => void> = [];
      const runExclusive: RunExclusive = (targetId, task) => {
        asked.push(targetId);
        return new Promise((resolve, reject) => { releases.push((holder) => task(holder).then(resolve, reject)); });
      };
      return { asked, releases, runExclusive };
    }
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

    it("takes the picture only once its turn comes, for the watched page", async () => {
      const g = gate();
      const { cdp, backend, frames } = watched({ viewportW: 400, viewportH: 700 }, undefined, g.runExclusive);
      await backend.start({ targetId: "t" });
      const refreshing = backend.refresh();
      await flush();
      expect(g.asked).toEqual(["t"]);
      expect(cdp.shots()).toEqual([]);
      expect(frames).toEqual([]);
      g.releases[0]();
      await refreshing;
      expect(cdp.shots()).toHaveLength(1);
      expect(frames).toHaveLength(1);
      await backend.stop();
    });

    it("the backstop queues too", async () => {
      const timers: { fn: () => void; ms: number }[] = [];
      const g = gate();
      const { cdp, backend } = watched({ viewportW: 400, viewportH: 700 }, timers, g.runExclusive);
      await backend.start({ targetId: "t" });
      const backstop = timers.filter((timer) => timer.ms === config.cdpBackstopIntervalMs).at(-1);
      const firing = (backstop!.fn as () => Promise<void>)();
      await flush();
      expect(g.asked).toEqual(["t"]);
      expect(cdp.shots()).toEqual([]);
      g.releases[0]();
      await firing;
      expect(cdp.shots()).toHaveLength(1);
      await backend.stop();
    });

    it("takes a fitted page's clipped picture on the fit session, compensating its scale factor", async () => {
      const g = gate();
      const { cdp, backend, frames } = watched({ viewportW: 1920, viewportH: 1080 }, undefined, g.runExclusive);
      await backend.start({ targetId: "t" });
      const refreshing = backend.refresh();
      await flush();
      // The worker's wiring hands the task the fit holder; a fitted page's clip runs on that session.
      g.releases[0]({ sessionId: "fit-session", deviceScaleFactor: 2 });
      await refreshing;
      expect(cdp.shots()).toEqual([{
        method: "Page.captureScreenshot",
        params: { format: "jpeg", quality: 55, captureBeyondViewport: false, clip: { x: 0, y: 0, width: 1920, height: 1080, scale: 0.25 } },
        sessionId: "fit-session",
      }]);
      // Output pixels: 1920 * 0.25 * 2 (fit scale factor) = 960 = maxWidth.
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({ vw: 1920, vh: 1080, backstop: true });
      await backend.stop();
    });

    it("publishes nothing when the watch ended or moved on while the picture waited", async () => {
      for (const ending of ["stop", "switch"] as const) {
        const g = gate();
        const { cdp, backend, frames } = watched({ viewportW: 400, viewportH: 700 }, undefined, g.runExclusive);
        await backend.start({ targetId: "t" });
        const refreshing = backend.refresh();
        await flush();
        if (ending === "stop") await backend.stop();
        else await backend.switchTarget({ targetId: "t" });
        g.releases[0]();
        await refreshing;
        // A switch starts a new capture of the same page: the old request is stale all the same.
        expect(cdp.shots(), ending).toEqual([]);
        expect(frames, ending).toEqual([]);
        await backend.stop();
      }
    });

    it("publishes nothing when the watch ended while the screenshot itself was in flight", async () => {
      const { cdp, backend, frames } = watched({ viewportW: 400, viewportH: 700 });
      await backend.start({ targetId: "t" });
      let finish!: () => void;
      const inFlight = new Promise<void>((resolve) => { finish = resolve; });
      cdp.call = async (method: string) => { if (method === "Page.captureScreenshot") { await inFlight; return { data: "late" }; } return {}; };
      const refreshing = backend.refresh();
      await flush();
      await backend.stop();
      finish();
      await refreshing;
      expect(frames).toEqual([]);
    });

    it("hands a failure of the picture back to the caller through the queue", async () => {
      const { cdp, backend } = watched({ viewportW: 400, viewportH: 700 }, undefined, (_targetId, task) => task(undefined));
      await backend.start({ targetId: "t" });
      cdp.call = async (method: string) => { if (method === "Page.captureScreenshot") throw new Error("target closed"); return {}; };
      await expect(backend.refresh()).rejects.toThrow("target closed");
      await backend.stop();
    });
  });
});

describe("CDP capture backend: stale pictures of a fitted page", () => {
  const config = { cdpFps: 20, cdpQuality: 55, cdpMaxWidth: 960, cdpBackstopIntervalMs: 10000 };
  const session = { targetId: "target-1", sessionId: "target-session", viewportW: 430, viewportH: 860 };
  const sessions = { ensure: async () => session, get: () => session, updateViewport: async () => session } as unknown as TargetSessions;

  async function started(judgeFrame?: (targetId: string, size: { width: number; height: number }) => "show" | "hold") {
    const cdp = new FakeCdp();
    const frames: { data: string }[] = [];
    const backend = new CdpCaptureBackend({ cdp: cdp as unknown as CdpClient, sessions, getConfig: () => config, onStatus: () => {}, onJpegFrame: (frame: { data: string }) => frames.push(frame), judgeFrame });
    await backend.start({ targetId: "target-1" });
    const send = async (id: number, data: string, metadata: Record<string, number>) => {
      cdp.emit("Page.screencastFrame", { sessionId: id, data, metadata }, "target-session");
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    };
    const acks = () => cdp.calls.filter((call) => call.method === "Page.screencastFrameAck").map((call) => call.params.sessionId);
    return { backend, frames, send, acks };
  }

  it("asks about every frame by the size it reports, and drops the ones it calls stale", async () => {
    const asked: Array<{ targetId: string; width: number; height: number }> = [];
    const { backend, frames, send } = await started((targetId, size) => {
      asked.push({ targetId, ...size });
      return size.width === 1198 ? "hold" : "show";
    });
    await send(1, "stale", { deviceWidth: 1198, deviceHeight: 726 });
    expect(frames).toEqual([]);
    await send(2, "good", { deviceWidth: 430, deviceHeight: 860 });
    expect(frames.map((frame) => frame.data)).toEqual(["good"]);
    expect(asked).toEqual([
      { targetId: "target-1", width: 1198, height: 726 },
      { targetId: "target-1", width: 430, height: 860 },
    ]);
    await backend.stop();
  });

  it("still acknowledges a frame it drops, or Chrome stops sending them", async () => {
    const { backend, send, acks } = await started(() => "hold");
    await send(7, "stale", { deviceWidth: 1198, deviceHeight: 726 });
    expect(acks()).toEqual([7]);
    await backend.stop();
  });

  it("counts a dropped frame as dropped, and does not let it count as the page painting", async () => {
    const { backend, send } = await started(() => "hold");
    await send(1, "stale", { deviceWidth: 1198, deviceHeight: 726 });
    expect(backend.metrics.sourceFrames).toBe(1);
    expect(backend.metrics.droppedFrames).toBe(1);
    expect(backend.metrics.sentFrames).toBe(0);
    expect(backend.current!.lastFrameAt).toBe(0);
    await backend.stop();
  });

  it("does not let a stale frame replace the good one waiting to go out", async () => {
    let verdict: "show" | "hold" = "show";
    const { backend, frames, send } = await started(() => verdict);
    await send(1, "first", { deviceWidth: 430, deviceHeight: 860 });
    // Inside the frame-rate gap the next good frame waits for its turn; a stale one must not push it out.
    await send(2, "waiting", { deviceWidth: 430, deviceHeight: 860 });
    verdict = "hold";
    await send(3, "stale", { deviceWidth: 1198, deviceHeight: 726 });
    await new Promise<void>((resolve) => setTimeout(resolve, 80));
    expect(frames.map((frame) => frame.data)).toEqual(["first", "waiting"]);
    await backend.stop();
  });

  it("shows a frame that reports no size, and shows everything when nobody judges", async () => {
    const asked: number[] = [];
    const judged = await started(() => { asked.push(1); return "hold"; });
    await judged.send(1, "no-size", {});
    expect(asked).toEqual([]);
    expect(judged.frames.map((frame) => frame.data)).toEqual(["no-size"]);
    await judged.backend.stop();

    const plain = await started();
    await plain.send(1, "wide", { deviceWidth: 1198, deviceHeight: 726 });
    expect(plain.frames.map((frame) => frame.data)).toEqual(["wide"]);
    await plain.backend.stop();
  });
});
