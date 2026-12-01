import { beforeEach, describe, it, expect, vi } from "vitest";
import { createActiveSpaceTracker, runWithStaleSpaceRetry } from "../src/index.ts";
import { repairViewportFit } from "../src/worker-client.ts";

// Finishing an agent script asks the worker to check its "fit to sidebar" pages (the script's own CDP
// session can knock one off). The real hook is exercised in worker-client.test.ts; here only its placement.
vi.mock("../src/worker-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/worker-client.ts")>()),
  repairViewportFit: vi.fn(async () => {}),
}));

describe("active ego task space", () => {
  it("routes omitted-space calls to the most recently opened space", () => {
    const tracker = createActiveSpaceTracker("dsh-agent");
    tracker.opened({ name: "open bilibili" }, { ok: true, id: 45, name: "open bilibili" });
    expect(tracker.current()).toBe(45);
  });

  it("tracks explicit selection and resets after closing the active space", () => {
    const tracker = createActiveSpaceTracker("dsh-agent");
    tracker.selected("research");
    expect(tracker.current()).toBe("research");
    tracker.closed("research", true);
    expect(tracker.current()).toBe("dsh-agent");
  });

  it("resets an ID-backed active space when closed by its name", () => {
    const tracker = createActiveSpaceTracker("dsh-agent");
    tracker.opened({ name: "task" }, { ok: true, id: 45, name: "task" });
    tracker.closed("task", true);
    expect(tracker.current()).toBe("dsh-agent");
  });

  it("resetToName drops a stale numeric id back to the remembered name", () => {
    const tracker = createActiveSpaceTracker("dsh-agent");
    tracker.opened({ name: "task" }, { ok: true, id: 45, name: "task" });
    expect(tracker.current()).toBe(45);
    tracker.resetToName();
    expect(tracker.current()).toBe("task");
  });

  it("resetToName falls back to the default space when no name is known", () => {
    const tracker = createActiveSpaceTracker("dsh-agent");
    tracker.selected(7);
    tracker.resetToName();
    expect(tracker.current()).toBe("dsh-agent");
  });
});

// ── stale-space retry (browser restart wipes the runtime's space table) ────

function fakeSubprocess(behavior: Array<{ exitCode: number | null; stdout?: string; stderr?: string }>) {
  let calls = 0;
  const mk = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) });
  return {
    spawn() {
      const b = behavior[Math.min(calls++, behavior.length - 1)];
      return {
        done: Promise.resolve({ exitCode: b.exitCode, signal: null }),
        collected: { stdout: mk(b.stdout ?? ""), stderr: mk(b.stderr ?? "") },
      };
    },
    get calls() { return calls; },
  };
}

const fakeCfg = (tracker: ReturnType<typeof createActiveSpaceTracker>) => ({
  egoBin: "x", egoCliArgs: "", graceMs: 5000, maxOutputBytes: 4096,
  configuredDefaultSpace: "dsh-agent", spaceTracker: tracker,
  get defaultSpace() { return tracker.current() },
}) as never;

const fakeCtx = (subprocess: unknown) => ({ subprocess }) as never;
const fakeExec = {} as never;

describe("runWithStaleSpaceRetry", () => {
  it("retries once with the space NAME after a stale numeric id failure", async () => {
    const tracker = createActiveSpaceTracker("dsh-agent");
    tracker.opened({ name: "task" }, { ok: true, id: 3, name: "task" });
    const subprocess = fakeSubprocess([
      { exitCode: 1, stderr: "Error: task space not found: 3" },
      { exitCode: 0, stdout: "@@DSH_RESULT@@{\"ok\":true}" },
    ]);
    const built: string[] = [];
    const result = await runWithStaleSpaceRetry(fakeCtx(subprocess), fakeCfg(tracker), fakeExec, () => {
      built.push(String(tracker.current()));
      return "script";
    });
    expect(result.ok).toBe(true);
    expect(subprocess.calls).toBe(2);
    expect(built).toEqual(["3", "task"]); // first attempt used the stale id, retry used the name
    expect(tracker.current()).toBe("task");
  });

  it("does not retry unrelated failures", async () => {
    const tracker = createActiveSpaceTracker("dsh-agent");
    tracker.opened({ name: "task" }, { ok: true, id: 3, name: "task" });
    const subprocess = fakeSubprocess([{ exitCode: 1, stderr: "some other error" }]);
    const result = await runWithStaleSpaceRetry(fakeCtx(subprocess), fakeCfg(tracker), fakeExec, () => "script");
    expect(result.ok).toBe(false);
    expect(subprocess.calls).toBe(1);
    expect(tracker.current()).toBe(3);
  });

  it("does not retry a stale-NAME failure (space genuinely gone)", async () => {
    const tracker = createActiveSpaceTracker("dsh-agent");
    const subprocess = fakeSubprocess([{ exitCode: 1, stderr: "Error: task space not found: research" }]);
    const result = await runWithStaleSpaceRetry(fakeCtx(subprocess), fakeCfg(tracker), fakeExec, () => "script");
    expect(result.ok).toBe(false);
    expect(subprocess.calls).toBe(1);
  });
});

describe("runWithStaleSpaceRetry and the viewport-fit repair", () => {
  beforeEach(() => { vi.mocked(repairViewportFit).mockClear(); });

  it("asks for one repair after the script finished, not before", async () => {
    const events: string[] = [];
    vi.mocked(repairViewportFit).mockImplementationOnce(async () => { events.push("repair"); });
    const subprocess = fakeSubprocess([{ exitCode: 0, stdout: "@@DSH_RESULT@@{\"ok\":true}" }]);
    const spawn = subprocess.spawn.bind(subprocess);
    subprocess.spawn = () => { events.push("script"); return spawn(); };
    const result = await runWithStaleSpaceRetry(fakeCtx(subprocess), fakeCfg(createActiveSpaceTracker("dsh-agent")), fakeExec, () => "script");
    expect(result.ok).toBe(true);
    expect(events).toEqual(["script", "repair"]);
  });

  it("also asks after a script that failed", async () => {
    const subprocess = fakeSubprocess([{ exitCode: 1, stderr: "boom" }]);
    const result = await runWithStaleSpaceRetry(fakeCtx(subprocess), fakeCfg(createActiveSpaceTracker("dsh-agent")), fakeExec, () => "script");
    expect(result.ok).toBe(false);
    expect(repairViewportFit).toHaveBeenCalledTimes(1);
  });

  it("asks once per call even when the stale-space retry ran the script twice", async () => {
    const tracker = createActiveSpaceTracker("dsh-agent");
    tracker.opened({ name: "task" }, { ok: true, id: 3, name: "task" });
    const subprocess = fakeSubprocess([
      { exitCode: 1, stderr: "Error: task space not found: 3" },
      { exitCode: 0, stdout: "@@DSH_RESULT@@{\"ok\":true}" },
    ]);
    await runWithStaleSpaceRetry(fakeCtx(subprocess), fakeCfg(tracker), fakeExec, () => "script");
    expect(subprocess.calls).toBe(2);
    expect(repairViewportFit).toHaveBeenCalledTimes(1);
  });

  it("asks even when building or running the script threw", async () => {
    const subprocess = fakeSubprocess([{ exitCode: 0, stdout: "@@DSH_RESULT@@{\"ok\":true}" }]);
    await expect(runWithStaleSpaceRetry(fakeCtx(subprocess), fakeCfg(createActiveSpaceTracker("dsh-agent")), fakeExec, () => { throw new Error("build failed"); })).rejects.toThrow("build failed");
    expect(repairViewportFit).toHaveBeenCalledTimes(1);
  });
});
