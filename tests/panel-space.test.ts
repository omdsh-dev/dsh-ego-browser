import { describe, expect, it } from "vitest";
import { createActiveSpaceTracker, openPanelWindow, panelSpaceName, spaceNameForSession } from "../src/index.ts";
import { TabActivity } from "../src/tab-keeper.ts";

// POST /api/ego/open-window carries the calling conversation's sessionId so the
// page lands in THAT conversation's task space (dsh-agent-<sid8>), the same name
// its own ego_* tools default to — not in the shared `dsh-agent` space.

interface FakeOptions {
  /** Whether session-scoped spaces are on; undefined leaves the flag off the config entirely. */
  scoped?: boolean;
  /** Configured default space (what the per-session trackers are seeded with). */
  base?: string;
  /** Move the sessionless tracker, as an agent call without a session id would. */
  selected?: string;
}

function harness({ scoped, base = "dsh-agent", selected }: FakeOptions = {}) {
  const scripts: string[] = [];
  const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) });
  const ctx = {
    subprocess: {
      spawn(spec: { stdio: { stdin: { data: string } } }) {
        scripts.push(spec.stdio.stdin.data);
        return {
          done: Promise.resolve({ exitCode: 0, signal: null }),
          collected: { stdout: reader('@@DSH_RESULT@@{"ok":true,"targetId":"T9"}'), stderr: reader("") },
        };
      },
    },
  };
  const tracker = createActiveSpaceTracker(base);
  if (selected !== undefined) tracker.selected(selected);
  const cfg = {
    egoBin: "x", egoCliArgs: "", graceMs: 5000, maxOutputBytes: 4096,
    configuredDefaultSpace: base, spaceTracker: tracker,
    get defaultSpace() { return tracker.current(); },
    ...(scoped === undefined ? {} : { sessionScopedSpaces: scoped }),
    tabActivity: new TabActivity(),
  };
  return { ctx: ctx as never, cfg: cfg as never, plain: cfg, scripts };
}

/** The space name a run's script pins the page to. */
const spaceOf = (script: string): string => {
  const match = script.match(/taskSpaces\.useOrCreate\(("(?:[^"\\]|\\.)*"|\d+)\)/);
  if (!match) throw new Error("no useOrCreate in script:\n" + script);
  return JSON.parse(match[1]!) as string;
};

describe("panelSpaceName", () => {
  it("uses the conversation's own scoped space when scoping is on", () => {
    const { plain } = harness({ scoped: true });
    expect(panelSpaceName(plain, "session-aaaa1111bbbb")).toBe("dsh-agent-aaaa1111");
    // Same helper, same answer, as the ego_* tools' per-session tracker uses.
    expect(panelSpaceName(plain, "session-aaaa1111bbbb")).toBe(spaceNameForSession("session-aaaa1111bbbb", "dsh-agent", true));
  });

  it("treats a missing flag as scoped (the setting's default is on)", () => {
    const { plain } = harness();
    expect(panelSpaceName(plain, "session-aaaa1111")).toBe("dsh-agent-aaaa1111");
  });

  it("falls back to the plain default space when scoping is off", () => {
    const { plain } = harness({ scoped: false });
    expect(panelSpaceName(plain, "session-aaaa1111")).toBe("dsh-agent");
  });

  it("keeps today's behaviour without a sessionId, including a moved sessionless space", () => {
    expect(panelSpaceName(harness({ scoped: true }).plain)).toBe("dsh-agent");
    expect(panelSpaceName(harness({ scoped: true }).plain, "")).toBe("dsh-agent");
    expect(panelSpaceName(harness({ scoped: true, selected: "research" }).plain)).toBe("research");
  });

  it("scopes from the configured default, not from whatever the sessionless tracker moved to", () => {
    const { plain } = harness({ scoped: true, selected: "research" });
    expect(panelSpaceName(plain, "session-aaaa1111")).toBe("dsh-agent-aaaa1111");
    expect(panelSpaceName(harness({ scoped: true, base: "my-agent" }).plain, "session-aaaa1111")).toBe("my-agent-aaaa1111");
  });

  it("treats an id with no usable characters like an absent one", () => {
    expect(panelSpaceName(harness({ scoped: true }).plain, "!!!")).toBe("dsh-agent");
    expect(panelSpaceName(harness({ scoped: true, selected: "research" }).plain, "###")).toBe("research");
  });
});

describe("openPanelWindow targets the calling conversation's task space", () => {
  it("scoped + sessionId: the script uses dsh-agent-<sid8>", async () => {
    const h = harness({ scoped: true });
    const result = await openPanelWindow(h.ctx, h.cfg, "https://example.com", "session-aaaa1111bbbb");
    expect(result).toEqual({ ok: true, targetId: "T9" });
    expect(h.scripts).toHaveLength(1);
    expect(spaceOf(h.scripts[0]!)).toBe("dsh-agent-aaaa1111");
    expect(h.scripts[0]).toContain('ego.createWindow("https://example.com")');
    // A person opened it, so the tab keeper leaves it alone.
    expect(h.plain.tabActivity.isKept("T9")).toBe(true);
  });

  it("two conversations get two different spaces", async () => {
    const h = harness({ scoped: true });
    await openPanelWindow(h.ctx, h.cfg, "about:blank", "session-aaaa1111");
    await openPanelWindow(h.ctx, h.cfg, "about:blank", "session-bbbb2222");
    expect(h.scripts.map(spaceOf)).toEqual(["dsh-agent-aaaa1111", "dsh-agent-bbbb2222"]);
  });

  it("unscoped + sessionId: the plain default space", async () => {
    const h = harness({ scoped: false });
    await openPanelWindow(h.ctx, h.cfg, "https://example.com", "session-aaaa1111");
    expect(spaceOf(h.scripts[0]!)).toBe("dsh-agent");
  });

  it("no sessionId: exactly today's script (the shared default space)", async () => {
    const h = harness({ scoped: true });
    await openPanelWindow(h.ctx, h.cfg, "https://example.com");
    expect(spaceOf(h.scripts[0]!)).toBe("dsh-agent");
    // Nothing else in the script changed.
    expect(h.scripts[0]).toBe(
      'const task = await taskSpaces.useOrCreate("dsh-agent")\n' +
      'const __created = await ego.createWindow("https://example.com")\n' +
      "console.log('@@DSH_RESULT@@' + JSON.stringify({ ok: true, targetId: __created && __created.targetId ? __created.targetId : null }))\n",
    );
  });

  it("still refuses non-http(s) urls before any script runs, whatever the session", async () => {
    const h = harness({ scoped: true });
    const result = await openPanelWindow(h.ctx, h.cfg, "file:///etc/passwd", "session-aaaa1111");
    expect(result.ok).toBe(false);
    expect(h.scripts).toEqual([]);
  });
});
