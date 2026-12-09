import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopAgentBrowser } from "../src/index.ts";

// stopAgentBrowser is the one stop path behind both the idle reaper and
// POST /api/ego/release. A fake ctx.subprocess stands in for `ego-browser
// --stop`; the browser pid's liveness is scripted through process.kill(pid, 0),
// the only way the function observes it.

const PID = 424242;

let stateDir: string;
const PREV_STATE_DIR = process.env.EGO_LINUX_STATE_DIR;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "ego-stop-browser-"));
  process.env.EGO_LINUX_STATE_DIR = stateDir;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (PREV_STATE_DIR === undefined) delete process.env.EGO_LINUX_STATE_DIR;
  else process.env.EGO_LINUX_STATE_DIR = PREV_STATE_DIR;
  rmSync(stateDir, { recursive: true, force: true });
});

const writeBrowserState = (text: string): void => writeFileSync(join(stateDir, "browser.json"), text);
const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) });

interface Spawned { argv: string[]; env: NodeJS.ProcessEnv | undefined; graceMs: number | undefined }

function fakeCtx(outcome: { exitCode: number | null; stderr?: string } | Error | "done-rejects" = { exitCode: 0 }) {
  const spawned: Spawned[] = [];
  const ctx = {
    subprocess: {
      spawn(spec: { argv: string[]; env?: NodeJS.ProcessEnv; graceMs?: number }) {
        spawned.push({ argv: [...spec.argv], env: spec.env, graceMs: spec.graceMs });
        if (outcome instanceof Error) throw outcome;
        const done = outcome === "done-rejects"
          ? Promise.reject(new Error("runner went away"))
          : Promise.resolve({ exitCode: outcome.exitCode, signal: null });
        const stderr = outcome === "done-rejects" ? "" : (outcome.stderr ?? "");
        return { done, collected: { stdout: reader(""), stderr: reader(stderr) } };
      },
    },
  };
  return { ctx: ctx as never, spawned };
}

/** process.kill(pid, 0) answers "alive" for `aliveFor` probes, then ESRCH. */
function pidAliveFor(aliveFor: number) {
  let probes = 0;
  return vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: number | string) => {
    if (pid !== PID) throw new Error("unexpected pid " + pid);
    if (signal !== 0) throw new Error("only existence probes are expected, got " + String(signal));
    if (++probes <= aliveFor) return true;
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  }) as never);
}

describe("stopAgentBrowser", () => {
  it("spawns --stop for a live browser and reports stopped once the pid is gone", async () => {
    writeBrowserState(JSON.stringify({ pid: PID, port: 9222 }));
    pidAliveFor(1); // alive before --stop, gone after it
    const { ctx, spawned } = fakeCtx();
    const result = await stopAgentBrowser(ctx, { egoBin: "/opt/ego-browser.mjs" });
    expect(result).toEqual({ ok: true, stopped: true });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.argv).toEqual([process.execPath, "/opt/ego-browser.mjs", "--stop"]);
    expect(spawned[0]!.graceMs).toBe(8000);
  });

  it("hands the runtime the resolved env (settings bridged exactly like every other spawn)", async () => {
    writeBrowserState(JSON.stringify({ pid: PID }));
    pidAliveFor(1);
    const { ctx, spawned } = fakeCtx();
    await stopAgentBrowser(ctx, { egoBin: "x", headless: true });
    expect(spawned[0]!.env?.EGO_LINUX_HEADLESS).toBe("1");
  });

  it("does nothing, and spawns nothing, when there is no state file", async () => {
    const { ctx, spawned } = fakeCtx();
    const beforeStop = vi.fn();
    const result = await stopAgentBrowser(ctx, { egoBin: "x" }, { beforeStop });
    expect(result).toEqual({ ok: true, stopped: false, reason: "not-running" });
    expect(spawned).toEqual([]);
    expect(beforeStop).not.toHaveBeenCalled();
  });

  it("runs beforeStop once, right before the spawn", async () => {
    writeBrowserState(JSON.stringify({ pid: PID }));
    pidAliveFor(1);
    const { ctx, spawned } = fakeCtx();
    const order: string[] = [];
    const beforeStop = vi.fn(() => { order.push(spawned.length === 0 ? "before-spawn" : "after-spawn"); });
    await stopAgentBrowser(ctx, { egoBin: "x" }, { beforeStop });
    expect(order).toEqual(["before-spawn"]);
    expect(beforeStop).toHaveBeenCalledTimes(1);
  });

  it("still runs --stop for a stale state file (to clear it), but reports stopped: false", async () => {
    writeBrowserState(JSON.stringify({ pid: PID }));
    pidAliveFor(0); // the recorded pid is already dead
    const { ctx, spawned } = fakeCtx();
    const result = await stopAgentBrowser(ctx, { egoBin: "x" });
    expect(result).toEqual({ ok: true, stopped: false, reason: "not-running" });
    expect(spawned).toHaveLength(1);
  });

  it("treats an unreadable state file the same way: --stop runs, nothing is claimed stopped", async () => {
    for (const text of ["{not json", "{}", JSON.stringify({ pid: "123" }), JSON.stringify({ pid: -1 }), ""]) {
      writeBrowserState(text);
      const kill = vi.spyOn(process, "kill");
      const { ctx, spawned } = fakeCtx();
      const result = await stopAgentBrowser(ctx, { egoBin: "x" });
      expect(result, text).toEqual({ ok: true, stopped: false, reason: "not-running" });
      expect(spawned, text).toHaveLength(1);
      expect(kill, text).not.toHaveBeenCalled();
      kill.mockRestore();
    }
  });

  it("fails when --stop exits non-zero, with the runtime's stderr as the error", async () => {
    writeBrowserState(JSON.stringify({ pid: PID }));
    pidAliveFor(5);
    const { ctx } = fakeCtx({ exitCode: 1, stderr: " could not reach the browser \n" });
    expect(await stopAgentBrowser(ctx, { egoBin: "x" })).toEqual({ ok: false, stopped: false, error: "could not reach the browser" });

    const { ctx: silent } = fakeCtx({ exitCode: 2 });
    expect((await stopAgentBrowser(silent, { egoBin: "x" })).error).toBe("ego-browser --stop exited with code 2");
    const { ctx: killed } = fakeCtx({ exitCode: null });
    expect((await stopAgentBrowser(killed, { egoBin: "x" })).error).toBe("ego-browser --stop exited with signal null");
  });

  it("fails when --stop exits 0 but the browser process is still alive after the settle window", async () => {
    writeBrowserState(JSON.stringify({ pid: PID }));
    pidAliveFor(Number.POSITIVE_INFINITY);
    const { ctx } = fakeCtx();
    const result = await stopAgentBrowser(ctx, { egoBin: "x" }, { settleMs: 250 });
    expect(result.ok).toBe(false);
    expect(result.stopped).toBe(false);
    expect(result.error).toMatch(/still running/);
  });

  it("waits within the settle window for a browser that is slow to exit", async () => {
    writeBrowserState(JSON.stringify({ pid: PID }));
    pidAliveFor(4); // the pre-check plus three more probes, then gone
    const { ctx } = fakeCtx();
    expect(await stopAgentBrowser(ctx, { egoBin: "x" }, { settleMs: 3000 })).toEqual({ ok: true, stopped: true });
  });

  it("never throws: a failing spawn or a rejected runner becomes { ok: false }", async () => {
    writeBrowserState(JSON.stringify({ pid: PID }));
    pidAliveFor(5);
    const { ctx: cannotSpawn } = fakeCtx(new Error("spawn node ENOENT"));
    const spawnFailure = await stopAgentBrowser(cannotSpawn, { egoBin: "x" });
    expect(spawnFailure.ok).toBe(false);
    expect(spawnFailure.stopped).toBe(false);
    expect(spawnFailure.error).toContain("ENOENT");

    const { ctx: rejects } = fakeCtx("done-rejects");
    const runnerFailure = await stopAgentBrowser(rejects, { egoBin: "x" });
    expect(runnerFailure.ok).toBe(false);
    expect(runnerFailure.error).toContain("runner went away");
  });

  it("is idempotent: once the browser is gone the next call is a clean no-op", async () => {
    writeBrowserState(JSON.stringify({ pid: PID }));
    pidAliveFor(1);
    const first = fakeCtx();
    expect((await stopAgentBrowser(first.ctx, { egoBin: "x" })).stopped).toBe(true);
    // The real runtime deletes browser.json on --stop; mirror that.
    rmSync(join(stateDir, "browser.json"));
    const second = fakeCtx();
    expect(await stopAgentBrowser(second.ctx, { egoBin: "x" })).toEqual({ ok: true, stopped: false, reason: "not-running" });
    expect(second.spawned).toEqual([]);
  });
});
