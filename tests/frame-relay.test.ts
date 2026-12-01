import { afterAll, beforeAll, beforeEach, describe, it, expect, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { initCastServer, stopCastWorker, FRAME_RELAY_DISABLED } from "../src/cast-server.ts";
import { repairViewportFit, viewportFitHinted } from "../src/worker-client.ts";
import { stopLoginExtensionBridge } from "../src/login-extension.ts";
import type { EgoRemoteSurface } from "../src/remote.ts";
import { resolveConfig } from "../src/config.ts";

// ── frame-relay master switch (settings: disableFrameRelay) ─────────────────
//
// Contract under test:
//   • relay OFF → the host spawns NO ego-cast worker (so no CDP/WGC screencast
//                 capture and no ffmpeg pull can start) and every worker-backed
//                 route answers a plain JSON refusal instead of a live stream;
//   • relay ON  → behavior is unchanged (the worker is used, SSE is bridged);
//   • the switch is read LIVE: flipping it stops a running worker at once, and
//                 flipping it back makes the routes serve again — no restart.
//
// EGO_LINUX_STATE_DIR is redirected to a throwaway dir for the whole file, so
// the fake state file can never point the plugin at a real worker on this
// machine. The stand-in worker is a REAL child process (real pid → a real
// SIGTERM) running the few loopback endpoints the host touches.

const STATE_DIR = mkdtempSync(join(tmpdir(), "ego-frame-relay-"));
// EGO_LINUX_STATE_DIR is already the state root (#97); ego-cast.json lives
// directly there, matching bin/ego-cast-worker.mjs.
const CAST_DIR = STATE_DIR;
const PREV_STATE_DIR = process.env.EGO_LINUX_STATE_DIR;
const WORKER_SCRIPT = fileURLToPath(new URL("./fixtures/fake-cast-worker.cjs", import.meta.url));

// The host snapshot starts the login bridge (it owns the panel's paired state),
// so it must not squat the production loopback port while tests run in parallel.
const PREV_LOGIN_PORT = process.env.EGO_LOGIN_EXTENSION_PORT;

beforeAll(() => {
  mkdirSync(CAST_DIR, { recursive: true });
  process.env.EGO_LINUX_STATE_DIR = STATE_DIR;
  process.env.EGO_LOGIN_EXTENSION_PORT = "53997";
});

afterAll(() => {
  stopLoginExtensionBridge();
  if (PREV_STATE_DIR === undefined) delete process.env.EGO_LINUX_STATE_DIR;
  else process.env.EGO_LINUX_STATE_DIR = PREV_STATE_DIR;
  if (PREV_LOGIN_PORT === undefined) delete process.env.EGO_LOGIN_EXTENSION_PORT;
  else process.env.EGO_LOGIN_EXTENSION_PORT = PREV_LOGIN_PORT;
  rmSync(STATE_DIR, { recursive: true, force: true });
});

function stateFilePath(): string {
  return join(CAST_DIR, "ego-cast.json");
}

function writeWorkerState(port: number, pid: number): void {
  writeFileSync(stateFilePath(), JSON.stringify({ port, pid }), "utf8");
}

interface FakeWorker { proc: ChildProcess; pid: number; port: number }

let workerSeq = 0;

/**
 * Start the stand-in worker. It binds an OS-chosen port and reports it through
 * a file, so the test never pre-allocates a port (which races with the other
 * listeners vitest runs in parallel).
 */
async function startFakeWorker(): Promise<FakeWorker> {
  const portFile = join(CAST_DIR, "worker-" + (++workerSeq) + ".port");
  rmSync(portFile, { force: true });
  const proc = spawn(process.execPath, [WORKER_SCRIPT, portFile], { stdio: "ignore" });
  const pid = proc.pid as number;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error("fake ego-cast worker exited with " + proc.exitCode);
    let port = 0;
    try { port = Number(readFileSync(portFile, "utf8")); } catch { port = 0; }
    if (Number.isInteger(port) && port > 0) {
      for (let i = 0; i < 40; i++) {
        try {
          const res = await fetch("http://127.0.0.1:" + port + "/api/health");
          if (res.ok) return { proc, pid, port };
        } catch { /* not up yet */ }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  try { proc.kill(); } catch { /* ignore */ }
  throw new Error("fake ego-cast worker did not start");
}

function killQuietly(worker: FakeWorker): void {
  try { if (worker.proc.exitCode === null && worker.proc.signalCode === null) worker.proc.kill(); } catch { /* ignore */ }
}

function waitForExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    proc.once("exit", () => { clearTimeout(timer); resolve(true); });
  });
}

/** Fake node:http response recording the status/headers/body handlers wrote. */
function makeRes() {
  const chunks: string[] = [];
  const res = {
    statusCode: 200,
    headersSent: false,
    headers: {} as Record<string, string>,
    ended: false,
    on() { return res; },
    once() { return res; },
    removeListener() { return res; },
    writeHead(status: number, headers?: Record<string, string>) {
      res.statusCode = status;
      res.headersSent = true;
      if (headers) for (const [k, v] of Object.entries(headers)) res.headers[k.toLowerCase()] = String(v);
      return res;
    },
    setHeader(key: string, value: string) { res.headers[key.toLowerCase()] = String(value); return res; },
    write(chunk: unknown) { chunks.push(String(chunk)); return true; },
    end(chunk?: unknown) { if (chunk !== undefined) chunks.push(String(chunk)); res.ended = true; return res; },
  };
  return Object.assign(res, { body: () => chunks.join("") });
}

/** Request stub that satisfies the /api/ego trust fence. */
function makeReq(path: string, method = "GET") {
  return {
    method,
    url: path,
    headers: { cookie: "dsh-auth-test=1", host: "127.0.0.1:3080" },
    async *[Symbol.asyncIterator]() { /* empty body */ },
  };
}

/** Same trust-fence-satisfying request, carrying a JSON body. */
function makeJsonReq(path: string, body: unknown, method = "POST") {
  const payload = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  return {
    method,
    url: path,
    headers: { cookie: "dsh-auth-test=1", host: "127.0.0.1:3080", "content-type": "application/json" },
    async *[Symbol.asyncIterator]() { yield payload; },
  };
}

type RouteHandler = (req: unknown, res: unknown) => unknown;

/** A live config bag: the tests mutate the switch the way the bridge does. */
type LiveConfig = { disableFrameRelay?: boolean } & Record<string, unknown>;

interface Harness {
  spawns: string[][];
  fire: () => void;
  invoke: (path: string, req?: unknown) => Promise<ReturnType<typeof makeRes>>;
  /** The Remote control plane the host publishes (src/remote.ts). */
  surface: EgoRemoteSurface;
}

/**
 * Mount initCastServer against a fake webServer/subprocess pair. The config
 * object is live (the plugin exposes it as a getter over the settings source),
 * so tests flip the switch the way the settings bridge does.
 */
function mount(
  cfg: object,
  opts: {
    /** Simulate a host that authorizes routes and passes the admitted peer. */
    routeAuth?: boolean;
    openAgentWindow?: () => Promise<unknown>;
    loginImport?: (o: unknown) => Promise<unknown>;
    getExecutorStatus?: () => Record<string, unknown>;
    openPanelWindow?: (url: string, sessionId?: string) => Promise<unknown>;
    releaseBrowser?: () => Promise<unknown>;
  } = {},
): Harness {
  const routes = new Map<string, RouteHandler>();
  const spawns: string[][] = [];
  const listeners = new Set<() => void>();
  const server = {
    register(o: { path: string; handler: RouteHandler }) {
      routes.set(o.path, o.handler);
      return () => routes.delete(o.path);
    },
  };
  const ctx = {
    get(name: string) {
      if (name === "webServer") return server;
    },
    effect: (fn: () => unknown) => fn(),
    subprocess: {
      // A spawn while the relay is OFF is a contract violation — fail loudly.
      spawn(spec: { argv: readonly string[] }) {
        spawns.push([...spec.argv]);
        throw new Error("subprocess.spawn must not be called while the frame relay is disabled");
      },
    },
    logger: Object.assign(() => undefined, { info() {}, warn() {}, error() {} }),
  };
  const live = cfg as LiveConfig;
  const bridge = {
    source: () => live,
    onChange(cb: () => void) { listeners.add(cb); return () => listeners.delete(cb); },
  };
  const surface = initCastServer(
    ctx as never,
    live as never,
    bridge as never,
    null,
    opts.openAgentWindow as never,
    opts.loginImport as never,
    opts.getExecutorStatus as never,
    opts.openPanelWindow as never,
    opts.releaseBrowser as never,
  );
  if (!surface) throw new Error("initCastServer did not return the Remote surface");
  return {
    spawns,
    surface,
    fire: () => { for (const cb of [...listeners]) cb(); },
    async invoke(path: string, req: unknown = makeReq(path), peer?: unknown) {
      const handler = routes.get(path);
      if (!handler) throw new Error("no route registered for " + path);
      const res = makeRes();
      await (handler as (r: unknown, s: unknown, p?: unknown) => unknown)(req, res, opts.routeAuth ? (peer ?? { peerId: "desktop" }) : undefined);
      return res;
    },
  };
}

function parseBody(res: ReturnType<typeof makeRes>): Record<string, unknown> {
  return JSON.parse(res.body()) as Record<string, unknown>;
}

/** Worker-backed routes the watch panel uses (GET/status lanes). */
const GATED_ROUTES = [
  "/api/ego/spaces",
  "/api/ego/thumb",
  "/api/ego/stream",
  "/api/ego/health",
  "/api/ego/video/status",
  "/api/ego/video",
];
/** Worker-backed POST routes (panel actions). */
const GATED_POST_ROUTES = [
  "/api/ego/input",
  "/api/ego/close",
  "/api/ego/flush",
  "/api/ego/viewport",
  "/api/ego/release",
];

describe("frame relay disabled", () => {
  it("refuses every worker-backed route with an explicit reason and no SSE", async () => {
    const h = mount(resolveConfig({ disableFrameRelay: true }));
    for (const path of GATED_ROUTES) {
      const res = await h.invoke(path);
      expect(res.statusCode, path).toBe(200);
      expect(res.headers["content-type"], path).toContain("application/json");
      const body = parseBody(res);
      expect(body.ok, path).toBe(false);
      expect(body.reason, path).toBe(FRAME_RELAY_DISABLED);
      expect(body.frameRelay, path).toBe(false);
      // A refusal is a complete, ended response — never a dangling stream.
      expect(res.ended, path).toBe(true);
      expect(res.headers["content-type"], path).not.toContain("text/event-stream");
    }
    for (const path of GATED_POST_ROUTES) {
      const res = await h.invoke(path, makeReq(path, "POST"));
      expect(parseBody(res).reason, path).toBe(FRAME_RELAY_DISABLED);
      expect(res.ended, path).toBe(true);
    }
  });

  it("never spawns the ego-cast worker (so no capture backend can start)", async () => {
    const h = mount(resolveConfig({ disableFrameRelay: true }));
    for (const path of GATED_ROUTES) await h.invoke(path);
    for (const path of GATED_POST_ROUTES) await h.invoke(path, makeReq(path, "POST"));
    // Flipping ANY setting while disabled must not spawn/push a worker either.
    h.fire();
    await h.invoke("/api/ego/spaces");
    expect(h.spawns).toEqual([]);
  });

  it("keeps the tab-list shape (and the sidebar auto-open counter) in the refusal", async () => {
    const h = mount(resolveConfig({ disableFrameRelay: true }));
    const body = parseBody(await h.invoke("/api/ego/spaces"));
    expect(body.spaces).toEqual([]);
    expect(typeof body.toolCallCount).toBe("number");
  });

  it("still enforces the trust fence on legacy hosts (no cookie → 401, not a refusal)", async () => {
    const h = mount(resolveConfig({ disableFrameRelay: true }));
    const res = await h.invoke("/api/ego/spaces", { method: "GET", url: "/api/ego/spaces", headers: {}, async *[Symbol.asyncIterator]() {} });
    expect(res.statusCode).toBe(401);
  });

  it("serves a host-admitted Desktop request without a legacy cookie (#115)", async () => {
    const h = mount(resolveConfig({ disableFrameRelay: true }), { routeAuth: true });
    const res = await h.invoke("/api/ego/spaces", { method: "GET", url: "/api/ego/spaces", headers: {}, async *[Symbol.asyncIterator]() {} });
    expect(res.statusCode).toBe(200);
    expect(parseBody(res).frameRelay).toBe(false);
  });

  it("leaves the non-relay routes working (raise / login-import are not frame paths)", async () => {
    let raised = 0;
    let imported = 0;
    const h = mount(resolveConfig({ disableFrameRelay: true }), {
      openAgentWindow: async () => { raised += 1; return { ok: true }; },
      loginImport: async () => { imported += 1; return { ok: true, imported: 3 }; },
    });
    expect(parseBody(await h.invoke("/api/ego/raise", makeReq("/api/ego/raise", "POST"))).ok).toBe(true);
    expect(parseBody(await h.invoke("/api/ego/login-import", makeReq("/api/ego/login-import", "POST"))).ok).toBe(true);
    expect([raised, imported]).toEqual([1, 1]);
  });
});

describe("frame relay enabled", () => {
  let worker: FakeWorker;
  const extraWorkers: FakeWorker[] = [];

  beforeAll(async () => {
    worker = await startFakeWorker();
    writeWorkerState(worker.port, worker.pid);
  });

  afterAll(() => {
    rmSync(stateFilePath(), { force: true });
    killQuietly(worker);
    for (const w of extraWorkers) killQuietly(w);
  });

  it("proxies the worker and bridges the SSE stream exactly as before", async () => {
    const h = mount(resolveConfig({}));
    const spaces = parseBody(await h.invoke("/api/ego/spaces"));
    expect(spaces.ok).toBe(true);
    expect(spaces.spaces).toEqual([{ targetId: "tab-1" }]);
    expect(spaces.frameRelay).toBe(true);

    const stream = await h.invoke("/api/ego/stream");
    expect(stream.headers["content-type"]).toBe("text/event-stream");
    expect(stream.body()).toContain(":ok");

    // The watch/capture status now rides on the Remote host snapshot.
    const snapshot = await h.surface.status();
    expect(snapshot.relay).toBe(true);
    expect((snapshot.watch as Record<string, unknown>).frameRelay).toBe(true);
    expect(snapshot.watch.state).toBe("streaming");
    // The live worker was found, so nothing was spawned.
    expect(h.spawns).toEqual([]);
  });

  it("serves one page still for the Spaces grid through the worker snapshot, with a clamped width", async () => {
    const h = mount(resolveConfig({}));
    const lastSnapshot = async () => (await (await fetch("http://127.0.0.1:" + worker.port + "/api/__last-snapshot")).json() as { lastSnapshot: unknown }).lastSnapshot;
    const direct = Number((await fetch("http://127.0.0.1:" + worker.port + "/api/snapshot?targetId=tab-1&maxWidth=300")).headers.get("content-length"));

    const ok = await h.invoke("/api/ego/thumb", makeReq("/api/ego/thumb?targetId=tab-1&w=300"));
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["content-type"]).toBe("image/png");
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(Number(ok.headers["content-length"])).toBe(direct);
    expect(ok.ended).toBe(true);
    expect(await lastSnapshot()).toEqual({ targetId: "tab-1", maxWidth: "300" });

    // Out-of-range and missing widths are clamped before they reach the worker.
    await h.invoke("/api/ego/thumb", makeReq("/api/ego/thumb?targetId=tab-1&w=99999"));
    expect(await lastSnapshot()).toEqual({ targetId: "tab-1", maxWidth: "640" });
    await h.invoke("/api/ego/thumb", makeReq("/api/ego/thumb?targetId=tab-1&w=5"));
    expect(await lastSnapshot()).toEqual({ targetId: "tab-1", maxWidth: "120" });
    await h.invoke("/api/ego/thumb", makeReq("/api/ego/thumb?targetId=tab-1"));
    expect(await lastSnapshot()).toEqual({ targetId: "tab-1", maxWidth: "360" });
    expect(h.spawns).toEqual([]);
  });

  it("refuses a malformed target id before it reaches the worker, and reports a vanished page as 404", async () => {
    const h = mount(resolveConfig({}));
    const lastSnapshot = async () => (await (await fetch("http://127.0.0.1:" + worker.port + "/api/__last-snapshot")).json() as { lastSnapshot: unknown }).lastSnapshot;
    await h.invoke("/api/ego/thumb", makeReq("/api/ego/thumb?targetId=tab-1&w=200"));
    const before = await lastSnapshot();
    for (const query of ["", "?targetId=", "?targetId=..%2Fetc", "?targetId=a%26b", "?targetId=" + "x".repeat(129)]) {
      const res = await h.invoke("/api/ego/thumb", makeReq("/api/ego/thumb" + query));
      expect(res.statusCode, query).toBe(400);
      expect(parseBody(res).ok, query).toBe(false);
    }
    expect(await lastSnapshot()).toEqual(before);

    const gone = await h.invoke("/api/ego/thumb", makeReq("/api/ego/thumb?targetId=gone-tab"));
    expect(gone.statusCode).toBe(404);
    expect(parseBody(gone).ok).toBe(false);
  });

  it("stops the running worker the moment the switch is flipped off, and serves again when flipped back", async () => {
    const cfg = resolveConfig({}) as unknown as LiveConfig;
    const h = mount(cfg);
    expect(parseBody(await h.invoke("/api/ego/spaces")).ok).toBe(true);

    // Flip the live config the way the settings bridge does (src/index.ts
    // exposes disableFrameRelay as a getter over the settings source), then let
    // the plugin's onChange listener react.
    cfg.disableFrameRelay = true;
    h.fire();
    // The worker owns the screencast/ffmpeg capture, so it must be SIGTERMed…
    expect(await waitForExit(worker.proc, 5000)).toBe(true);
    // …and every relay route is refused from then on.
    expect(parseBody(await h.invoke("/api/ego/stream")).reason).toBe(FRAME_RELAY_DISABLED);
    expect(parseBody(await h.invoke("/api/ego/spaces")).ok).toBe(false);

    // Flip it back on: the routes serve a live worker again, no host restart.
    const revived = await startFakeWorker();
    extraWorkers.push(revived);
    writeWorkerState(revived.port, revived.pid);
    cfg.disableFrameRelay = false;
    h.fire();
    expect(parseBody(await h.invoke("/api/ego/spaces")).ok).toBe(true);
    expect(await waitForExit(revived.proc, 2000)).toBe(false);
  });
});

// ── Remote control plane (src/remote.ts) ───────────────────────────────────
//
// The panel no longer polls plugin HTTP routes. The host publishes ONE snapshot
// (`egoBrowser/status`: executor diagnostics + login-bridge health + worker
// watch status) and the watch lease (`egoBrowser/watch`) over the DSH Remote
// channel; these cases pin the surface behind those two endpoints. The
// decorator-marked gateway around it is a pass-through.

describe("remote control plane", () => {
  let worker: FakeWorker;

  beforeAll(async () => {
    worker = await startFakeWorker();
    writeWorkerState(worker.port, worker.pid);
  });

  afterAll(() => {
    rmSync(stateFilePath(), { force: true });
    killQuietly(worker);
  });

  it("reports the disabled snapshot and refuses leases while the relay is off", async () => {
    const h = mount(resolveConfig({ disableFrameRelay: true }));
    const snapshot = await h.surface.status();
    expect(snapshot.relay).toBe(false);
    expect(snapshot.watch.frameRelay).toBe(false);
    expect(snapshot.watch.reason).toBe(FRAME_RELAY_DISABLED);
    // The login bridge is host-only state, so it still arrives with the relay off.
    expect(typeof snapshot.login).toBe("object");

    const lease = await h.surface.watch({ action: "stop" });
    expect(lease.reason).toBe(FRAME_RELAY_DISABLED);
    // Nothing may spawn a capture worker while the relay is off.
    expect(h.spawns).toEqual([]);
  });

  it("answers one snapshot with the executor diagnostics, login bridge and watch state", async () => {
    const h = mount(resolveConfig({}), {
      getExecutorStatus: () => ({ mode: "resident", pid: 4242, ageMs: 120000 }),
    });
    const snapshot = await h.surface.status();
    expect(snapshot.relay).toBe(true);
    expect(snapshot.executor).toEqual({ mode: "resident", pid: 4242, ageMs: 120000 });
    expect(snapshot.watch.state).toBe("streaming");
    expect(snapshot.watch.frameRelay).toBe(true);
    expect(snapshot.login.ok).toBe(true);
    // The login health carries its own freshness stamp: the panel expires
    // `paired` locally instead of polling the bridge.
    expect(typeof snapshot.login.lastSeenAt).toBe("number");
    expect(h.spawns).toEqual([]);
  });

  it("proxies the watch lease to the worker (start/switch/stop)", async () => {
    const h = mount(resolveConfig({}));
    const started = await h.surface.watch({ action: "start", clientId: "c1", targetId: "tab-1", maxWidth: 1280 });
    expect(started.ok).toBe(true);
    expect(started.state).toBe("streaming");
    expect(started.targetId).toBe("tab-1");

    const switched = await h.surface.watch({ action: "switch", clientId: "c1", targetId: "tab-1" });
    expect(switched.ok).toBe(true);

    const stopped = await h.surface.watch({ action: "stop", clientId: "c1" });
    expect(stopped.ok).toBe(true);
    expect(stopped.state).toBe("idle");
    // A live worker is reused, never respawned.
    expect(h.spawns).toEqual([]);
  });
});

// ── panel "fit to sidebar": POST /api/ego/viewport ──────────────────────────
//
// The host validates and clamps, then proxies to the worker, which owns the CDP
// emulation. The stand-in worker records the last body it received, so these
// cases assert exactly what the host forwards and what it hands back.

describe("viewport route (/api/ego/viewport)", () => {
  const ROUTE = "/api/ego/viewport";
  let worker: FakeWorker;

  beforeAll(async () => {
    worker = await startFakeWorker();
    writeWorkerState(worker.port, worker.pid);
  });

  afterAll(() => {
    rmSync(stateFilePath(), { force: true });
    killQuietly(worker);
  });

  const lastViewport = async () =>
    (await (await fetch("http://127.0.0.1:" + worker.port + "/api/__last-viewport")).json() as { lastViewport: unknown }).lastViewport;
  const post = (h: Harness, body: unknown) => h.invoke(ROUTE, makeJsonReq(ROUTE, body));

  it("proxies an apply with the clamped body and returns the worker answer verbatim", async () => {
    const h = mount(resolveConfig({}));
    const res = await post(h, { targetId: "tab-1", width: 400, height: 700, deviceScaleFactor: 2 });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(parseBody(res)).toEqual({ ok: true, fit: true, viewport: { width: 400, height: 700 }, deviceScaleFactor: 2 });
    expect(await lastViewport()).toEqual({ targetId: "tab-1", width: 400, height: 700, deviceScaleFactor: 2 });
    expect(h.spawns).toEqual([]);
  });

  it("rounds and clamps size and pixel ratio before forwarding, and leaves an absent ratio absent", async () => {
    const h = mount(resolveConfig({}));
    await post(h, { width: 399.6, height: 700.4 });
    // No targetId, no deviceScaleFactor: the worker applies its own defaults (active page, ratio 1).
    expect(await lastViewport()).toEqual({ width: 400, height: 700 });

    expect(parseBody(await post(h, { width: 10, height: 99999, deviceScaleFactor: 9 }))).toEqual({
      ok: true, fit: true, viewport: { width: 240, height: 2160 }, deviceScaleFactor: 3,
    });
    expect(await lastViewport()).toEqual({ width: 240, height: 2160, deviceScaleFactor: 3 });

    await post(h, { width: 400, height: 700, deviceScaleFactor: 0.2 });
    expect(await lastViewport()).toEqual({ width: 400, height: 700, deviceScaleFactor: 1 });
    await post(h, { width: 400, height: 700, deviceScaleFactor: 2.456 });
    expect(await lastViewport()).toEqual({ width: 400, height: 700, deviceScaleFactor: 2.46 });
  });

  it("forwards only the known fields (no passthrough of arbitrary body keys)", async () => {
    const h = mount(resolveConfig({}));
    await post(h, { targetId: "tab-1", width: 400, height: 700, mobile: true, evil: "x", clear: false });
    expect(await lastViewport()).toEqual({ targetId: "tab-1", width: 400, height: 700 });
  });

  it("clears with { clear: true } and ignores any size sent along", async () => {
    const h = mount(resolveConfig({}));
    const res = await post(h, { targetId: "tab-1", clear: true, width: 400, height: 700 });
    expect(res.statusCode).toBe(200);
    expect(parseBody(res)).toEqual({ ok: true, fit: false });
    expect(await lastViewport()).toEqual({ targetId: "tab-1", clear: true });
    await post(h, { clear: true });
    expect(await lastViewport()).toEqual({ clear: true });
  });

  it("rejects malformed bodies with 400 before anything reaches the worker", async () => {
    const h = mount(resolveConfig({}));
    await post(h, { targetId: "tab-1", width: 333, height: 555 });
    const before = await lastViewport();
    const bad: Array<[string, unknown]> = [
      ["empty body", {}],
      ["missing height", { width: 400 }],
      ["missing width", { height: 700 }],
      ["zero width", { width: 0, height: 700 }],
      ["negative height", { width: 400, height: -1 }],
      ["string size", { width: "400", height: "700" }],
      ["null size", { width: null, height: 700 }],
      ["clear is not exactly true", { clear: "true" }],
      ["empty targetId", { targetId: "", width: 400, height: 700 }],
      ["non-string targetId", { targetId: 7, width: 400, height: 700 }],
      ["non-string targetId on clear", { targetId: ["a"], clear: true }],
      ["string deviceScaleFactor", { width: 400, height: 700, deviceScaleFactor: "2" }],
      ["null deviceScaleFactor", { width: 400, height: 700, deviceScaleFactor: null }],
      ["not JSON at all", "{nope"],
    ];
    for (const [label, body] of bad) {
      const res = await post(h, body);
      expect(res.statusCode, label).toBe(400);
      const parsed = parseBody(res);
      expect(parsed.ok, label).toBe(false);
      expect(typeof parsed.error, label).toBe("string");
    }
    expect(parseBody(await post(h, {})).error).toBe("width and height (or clear) are required");
    expect(await lastViewport()).toEqual(before);
  });

  it("passes the worker's 404 (unknown page) and 502 (CDP failure) through with their status", async () => {
    const h = mount(resolveConfig({}));
    const gone = await post(h, { targetId: "gone-tab", width: 400, height: 700 });
    expect(gone.statusCode).toBe(404);
    expect(parseBody(gone)).toEqual({ ok: false, error: "target not found" });
    const broken = await post(h, { targetId: "cdp-broken", width: 400, height: 700 });
    expect(broken.statusCode).toBe(502);
    expect(parseBody(broken).ok).toBe(false);
    expect(String(parseBody(broken).error)).toContain("timed out");
  });

  it("is refused while the frame relay is off, without spawning a worker", async () => {
    const h = mount(resolveConfig({ disableFrameRelay: true }));
    const res = await post(h, { width: 400, height: 700 });
    expect(res.statusCode).toBe(200);
    expect(parseBody(res).reason).toBe(FRAME_RELAY_DISABLED);
    expect(parseBody(res).ok).toBe(false);
    expect(h.spawns).toEqual([]);
  });
});

// A finished agent script asks the worker to repair fitted pages (its own screenshot can knock a fit off a
// page). The hook stays silent until the panel has applied a fit through this route.

describe("viewport route arms the post-script repair", () => {
  const ROUTE = "/api/ego/viewport";
  let worker: FakeWorker;

  beforeAll(async () => {
    worker = await startFakeWorker();
  });

  afterAll(() => {
    rmSync(stateFilePath(), { force: true });
    killQuietly(worker);
  });

  beforeEach(async () => {
    // Drop any hint an earlier test left behind: with no worker on record the hook disarms itself.
    rmSync(stateFilePath(), { force: true });
    await repairViewportFit();
    writeWorkerState(worker.port, worker.pid);
  });

  const post = (h: Harness, body: unknown) => h.invoke(ROUTE, makeJsonReq(ROUTE, body));
  const repairs = async () =>
    (await (await fetch("http://127.0.0.1:" + worker.port + "/api/__repairs")).json() as { repairRequests: number; fits: number });

  it("stays silent while no fit was applied", async () => {
    await repairViewportFit();
    expect((await repairs()).repairRequests).toBe(0);
    expect(viewportFitHinted()).toBe(false);
  });

  it("is armed by an applied fit: the next finished script reaches the worker", async () => {
    const h = mount(resolveConfig({}));
    expect((await post(h, { targetId: "tab-1", width: 400, height: 700, deviceScaleFactor: 2 })).statusCode).toBe(200);
    expect(viewportFitHinted()).toBe(true);
    const before = (await repairs()).repairRequests;
    await repairViewportFit();
    expect((await repairs()).repairRequests).toBe(before + 1);
  });

  it("is not armed by a clear, a refused request, or a failed one", async () => {
    const h = mount(resolveConfig({}));
    await post(h, { targetId: "tab-1", clear: true });
    await post(h, {});
    await post(h, { targetId: "gone-tab", width: 400, height: 700 });
    await post(h, { targetId: "cdp-broken", width: 400, height: 700 });
    expect(viewportFitHinted()).toBe(false);
    const before = (await repairs()).repairRequests;
    await repairViewportFit();
    expect((await repairs()).repairRequests).toBe(before);
  });

  it("disarms once the worker holds no fit any more", async () => {
    const h = mount(resolveConfig({}));
    await post(h, { targetId: "tab-1", width: 400, height: 700 });
    await post(h, { targetId: "tab-1", clear: true });
    const before = (await repairs()).repairRequests;
    await repairViewportFit(); // the worker answers fits: 0 ...
    expect((await repairs()).repairRequests).toBe(before + 1);
    expect(viewportFitHinted()).toBe(false);
    await repairViewportFit(); // ... so the next script costs nothing
    expect((await repairs()).repairRequests).toBe(before + 1);
  });
});

describe("viewport route without a live worker", () => {
  it("answers 400 'no live agent browser' for a valid request, and never reaches a worker for an invalid one", async () => {
    rmSync(stateFilePath(), { force: true });
    const h = mount(resolveConfig({}));
    const res = await h.invoke("/api/ego/viewport", makeJsonReq("/api/ego/viewport", { width: 400, height: 700 }));
    expect(res.statusCode).toBe(400);
    expect(parseBody(res)).toEqual({ ok: false, error: "no live agent browser" });

    // Validation runs first: a malformed request must not even try to start a worker.
    const spawnsBefore = h.spawns.length;
    const bad = await h.invoke("/api/ego/viewport", makeJsonReq("/api/ego/viewport", {}));
    expect(bad.statusCode).toBe(400);
    expect(parseBody(bad).error).toBe("width and height (or clear) are required");
    expect(h.spawns.length).toBe(spawnsBefore);
  });
});

// ── manual release: POST /api/ego/release ───────────────────────────────────

describe("release route (/api/ego/release)", () => {
  const ROUTE = "/api/ego/release";
  const call = (h: Harness, body?: unknown) => h.invoke(ROUTE, body === undefined ? makeReq(ROUTE, "POST") : makeJsonReq(ROUTE, body));

  it("answers { ok: true, stopped: false } when no browser is running", async () => {
    let calls = 0;
    const h = mount(resolveConfig({}), { releaseBrowser: async () => { calls += 1; return { ok: true, stopped: false }; } });
    const res = await call(h);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(parseBody(res)).toEqual({ ok: true, stopped: false });
    expect(calls).toBe(1);
  });

  it("answers { ok: true, stopped: true } once the browser was stopped", async () => {
    const h = mount(resolveConfig({}), { releaseBrowser: async () => ({ ok: true, stopped: true }) });
    const res = await call(h);
    expect(res.statusCode).toBe(200);
    expect(parseBody(res)).toEqual({ ok: true, stopped: true });
  });

  it("answers 502 { ok: false, error } when the stop failed, and when the stopper throws", async () => {
    const failed = mount(resolveConfig({}), { releaseBrowser: async () => ({ ok: false, stopped: false, error: "ego-browser --stop exited with code 1" }) });
    const res = await call(failed);
    expect(res.statusCode).toBe(502);
    expect(parseBody(res)).toEqual({ ok: false, error: "ego-browser --stop exited with code 1" });

    const thrown = mount(resolveConfig({}), { releaseBrowser: async () => { throw new Error("spawn exploded"); } });
    const crashed = await call(thrown);
    expect(crashed.statusCode).toBe(502);
    expect(parseBody(crashed)).toEqual({ ok: false, error: "spawn exploded" });

    // A failure without a message still says something.
    const silent = mount(resolveConfig({}), { releaseBrowser: async () => ({ ok: false, stopped: false }) });
    expect(parseBody(await call(silent)).error).toBe("release failed");
  });

  it("ignores the request body entirely", async () => {
    let calls = 0;
    const h = mount(resolveConfig({}), { releaseBrowser: async () => { calls += 1; return { ok: true, stopped: true }; } });
    expect(parseBody(await call(h, "{not json")).stopped).toBe(true);
    expect(parseBody(await call(h, { stopped: false, evil: true })).stopped).toBe(true);
    expect(calls).toBe(2);
  });

  it("only releases for a POST the host admitted", async () => {
    const releaseBrowser = vi.fn(async () => ({ ok: true, stopped: true }));
    const h = mount(resolveConfig({}), { releaseBrowser });
    const read = await h.invoke(ROUTE);
    expect(read.statusCode).toBe(405);
    expect(read.headers.allow).toBe("POST");
    const req = makeReq(ROUTE, "POST");
    req.headers.cookie = "other-cookie=1";
    expect((await h.invoke(ROUTE, req)).statusCode).toBe(401);
    expect(releaseBrowser).not.toHaveBeenCalled();
    // a host that authorizes routes itself admits Desktop, which carries no web cookie
    const desktop = mount(resolveConfig({}), { releaseBrowser, routeAuth: true });
    const bare = makeReq(ROUTE, "POST");
    bare.headers.cookie = "";
    expect((await desktop.invoke(ROUTE, bare)).statusCode).toBe(200);
    expect(releaseBrowser).toHaveBeenCalledTimes(1);
  });

  it("is idempotent: repeated releases keep answering 200", async () => {
    const results = [{ ok: true, stopped: true }, { ok: true, stopped: false }, { ok: true, stopped: false }];
    const h = mount(resolveConfig({}), { releaseBrowser: async () => results.shift()! });
    expect((await call(h)).statusCode).toBe(200);
    expect(parseBody(await call(h))).toEqual({ ok: true, stopped: false });
    expect(parseBody(await call(h))).toEqual({ ok: true, stopped: false });
  });

  it("is refused while the frame relay is off and never calls the stopper", async () => {
    let calls = 0;
    const h = mount(resolveConfig({ disableFrameRelay: true }), { releaseBrowser: async () => { calls += 1; return { ok: true, stopped: true }; } });
    const res = await call(h);
    expect(parseBody(res).reason).toBe(FRAME_RELAY_DISABLED);
    expect(parseBody(res).ok).toBe(false);
    expect(calls).toBe(0);
  });

  it("reports an honest 502 when the host build wires no stopper", async () => {
    const h = mount(resolveConfig({}));
    const res = await call(h);
    expect(res.statusCode).toBe(502);
    expect(parseBody(res).ok).toBe(false);
  });

  it("works without any worker (it never touches one)", async () => {
    rmSync(stateFilePath(), { force: true });
    const h = mount(resolveConfig({}), { releaseBrowser: async () => ({ ok: true, stopped: true }) });
    expect(parseBody(await call(h)).stopped).toBe(true);
    expect(h.spawns).toEqual([]);
  });
});

// ── panel "+" / address bar: POST /api/ego/open-window ──────────────────────

describe("open-window route (/api/ego/open-window)", () => {
  const ROUTE = "/api/ego/open-window";
  const open = async (body: unknown, opts: { relayOff?: boolean } = {}) => {
    const calls: Array<{ url: string; sessionId?: string; argc: number }> = [];
    const h = mount(resolveConfig(opts.relayOff ? { disableFrameRelay: true } : {}), {
      openPanelWindow: async (...args: unknown[]) => {
        calls.push({ url: args[0] as string, sessionId: args[1] as string | undefined, argc: args.length });
        return { ok: true, targetId: "T9" };
      },
    });
    const res = await h.invoke(ROUTE, makeJsonReq(ROUTE, body));
    return { res, calls };
  };

  it("forwards the calling conversation's sessionId (trimmed) next to the url", async () => {
    const { res, calls } = await open({ url: "https://example.com/a", sessionId: "  session-3f2a1b9c-aaaa  " });
    expect(res.statusCode).toBe(200);
    expect(parseBody(res)).toEqual({ ok: true, targetId: "T9" });
    expect(calls).toEqual([{ url: "https://example.com/a", sessionId: "session-3f2a1b9c-aaaa", argc: 2 }]);
  });

  it("accepts the 1 and 200 character boundaries", async () => {
    expect((await open({ sessionId: "x" })).calls[0]!.sessionId).toBe("x");
    const longest = "s".repeat(200);
    expect((await open({ sessionId: longest })).calls[0]!.sessionId).toBe(longest);
  });

  it("ignores an absent or invalid sessionId — today's behaviour, never a 400", async () => {
    const invalid: unknown[] = [undefined, "", "   ", "s".repeat(201), 123, null, true, ["abc"], { id: "abc" }];
    for (const sessionId of invalid) {
      const { res, calls } = await open({ url: "https://example.com", sessionId });
      expect(res.statusCode, JSON.stringify(sessionId)).toBe(200);
      expect(calls, JSON.stringify(sessionId)).toEqual([{ url: "https://example.com", sessionId: undefined, argc: 2 }]);
    }
  });

  it("keeps the url handling unchanged (empty → about:blank) and the response shape", async () => {
    const { res, calls } = await open({ sessionId: "session-abc" });
    expect(parseBody(res)).toEqual({ ok: true, targetId: "T9" });
    expect(calls[0]!.url).toBe("about:blank");
  });

  it("is still refused while the relay is off, without calling the opener", async () => {
    const { res, calls } = await open({ url: "https://example.com", sessionId: "session-abc" }, { relayOff: true });
    expect(parseBody(res).reason).toBe(FRAME_RELAY_DISABLED);
    expect(calls).toEqual([]);
  });
});

describe("stopCastWorker", () => {
  it("SIGTERMs a live worker recorded in ego-cast.json and reports false when none is live", async () => {
    const worker = await startFakeWorker();
    writeWorkerState(worker.port, worker.pid);
    expect(await stopCastWorker()).toBe(true);
    expect(await waitForExit(worker.proc, 5000)).toBe(true);
    rmSync(stateFilePath(), { force: true });
    expect(await stopCastWorker()).toBe(false);
  });
});
