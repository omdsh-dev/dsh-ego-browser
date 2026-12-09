import { describe, it, expect } from "vitest";
import { mkdtemp, writeFile, rm, readFile, mkdir, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error runtime chrome.mjs is plain ESM without a .d.ts
import { __test } from "../runtime/ego-linux/src/chrome.mjs";

/**
 * The macOS paths read the process table through the injected `host`, so a
 * staged listing stands in for ps/pgrep on any test machine and nothing real
 * is ever signalled.
 */
interface Row {
  pid: number;
  command: string;
}

interface KillRecord {
  pid: number;
  signal: string;
}

interface HostOptions {
  /** "pgrep" makes the ps listing answer nothing so the pgrep fallback answers; "ps-only" lets ps answer and pgrep is never reached; "none" fails both. */
  listing?: "pgrep" | "ps-only" | "none";
  /** Which signal actually ends a process. "never" simulates one stuck in an uninterruptible wait. */
  dieOn?: string | "never";
  /** What the SingletonLock readlink returns; "ENOENT" (default) throws. */
  readlinkTarget?: string | "ENOENT";
}

function darwinHost(rows: Row[], alive: Set<number>, options: HostOptions = {}) {
  const { listing = "pgrep", dieOn = "SIGKILL", readlinkTarget = "ENOENT" } = options;
  const killed: KillRecord[] = [];
  const calls: string[][] = [];
  const host = {
    platform: "darwin",
    capture: async (_file: string, args: string[]) => {
      calls.push(args);
      if (listing === "none") return null;
      // ps (-axww) is tried first; zero rows falls through to pgrep (-lf).
      if (listing === "pgrep" && args[0] === "-axww") return "";
      return rows.map((r) => `${r.pid} ${r.command}`).join("\n");
    },
    kill: (pid: number, signal: string) => {
      killed.push({ pid, signal });
      if (signal === dieOn) alive.delete(pid);
    },
    readlink: async () => {
      if (readlinkTarget === "ENOENT") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return readlinkTarget;
    },
    isAlive: (pid: number) => alive.has(pid),
    sleep: async () => {},
  };
  return { host, killed, alive, calls };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function fixture(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  return {
    dir,
    lockFiles: async () => {
      for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
        await writeFile(join(dir, name), "held");
      }
    },
    cleanup: async () => rm(dir, { recursive: true, force: true }),
  };
}

describe("ownsOurProfile on darwin (#125)", () => {
  const PROFILE = "/Users/tester/Library/Application Support/ego browser";

  it("is true for the exact --user-data-dir argument", async () => {
    const rows = [
      {
        pid: 4242,
        command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${PROFILE} --class=ego-lite-linux`,
      },
    ];
    const { host } = darwinHost(rows, new Set([4242]));
    expect(await __test.ownsOurProfile(4242, PROFILE, host)).toBe(true);
  });

  it("is false for a profile that only shares our path as a prefix", async () => {
    const ours = "/Users/tester/Library/Application Support/ego";
    const rows = [
      {
        pid: 4242,
        command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${ours}-2 --class=ego-lite-linux`,
      },
    ];
    const { host } = darwinHost(rows, new Set([4242]));
    expect(await __test.ownsOurProfile(4242, ours, host)).toBe(false);
  });

  it("is false for --type= children that inherit the profile flag", async () => {
    const rows = [
      {
        pid: 4243,
        command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper --type=renderer --user-data-dir=${PROFILE}`,
      },
    ];
    const { host } = darwinHost(rows, new Set([4243]));
    expect(await __test.ownsOurProfile(4243, PROFILE, host)).toBe(false);
  });

  it("never reports our own pid as an owner", async () => {
    const rows = [{ pid: process.pid, command: `/usr/bin/node chrome.mjs --user-data-dir=${PROFILE}` }];
    const { host } = darwinHost(rows, new Set([process.pid]));
    expect(await __test.ownsOurProfile(process.pid, PROFILE, host)).toBe(false);
  });

  it("is false when the process table cannot be read", async () => {
    const { host } = darwinHost([], new Set([4242]), { listing: "none" });
    expect(await __test.ownsOurProfile(4242, PROFILE, host)).toBe(false);
  });
});

describe("darwin listing order (#125)", () => {
  const PROFILE = "/Users/tester/Library/Application Support/ego browser";

  it("consults ps -axww first and trusts its untruncated answer alone", async () => {
    const rows = [
      {
        pid: 4242,
        command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${PROFILE} --class=ego-lite-linux`,
      },
    ];
    const { host, calls } = darwinHost(rows, new Set([4242]), { listing: "ps-only" });
    expect(await __test.ownsOurProfile(4242, PROFILE, host)).toBe(true);
    expect(calls).toEqual([["-axww", "-o", "pid=,command="]]);
  });

  it("falls back to pgrep only after ps produced no rows", async () => {
    const rows = [
      {
        pid: 4242,
        command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${PROFILE} --class=ego-lite-linux`,
      },
    ];
    const { host, calls } = darwinHost(rows, new Set([4242]));
    expect(await __test.ownsOurProfile(4242, PROFILE, host)).toBe(true);
    expect(calls).toEqual([
      ["-axww", "-o", "pid=,command="],
      ["-lf", "."],
    ]);
  });
});

describe("clearProfileLock on darwin (#125)", () => {
  it("SIGTERMs then SIGKILLs the exact owner and removes the lock files", async () => {
    const f = await fixture("ego-darwin-lock-");
    try {
      await f.lockFiles();
      const sibling = `${f.dir}-2`; // shares our path as a prefix; must not match
      const rows = [
        {
          pid: 4242,
          command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${f.dir} --class=ego-lite-linux --no-first-run`,
        },
        {
          pid: 9001,
          command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${sibling} --class=ego-lite-linux`,
        },
        {
          pid: 9002,
          command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper --type=renderer --user-data-dir=${f.dir}`,
        },
      ];
      const { host, killed } = darwinHost(rows, new Set([4242, 9001, 9002]));
      expect(await __test.clearProfileLock(f.dir, host)).toBe(true);
      // Collected first, signalled second: the unrelated pids are untouched.
      expect(killed).toEqual([
        { pid: 4242, signal: "SIGTERM" },
        { pid: 4242, signal: "SIGKILL" },
      ]);
      for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
        expect(await pathExists(join(f.dir, name))).toBe(false);
      }
    } finally {
      await f.cleanup();
    }
  });

  it("does not SIGKILL a browser that exits on SIGTERM", async () => {
    const f = await fixture("ego-darwin-lock-");
    try {
      await f.lockFiles();
      const rows = [
        {
          pid: 4242,
          command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${f.dir}`,
        },
      ];
      const { host, killed } = darwinHost(rows, new Set([4242]), { dieOn: "SIGTERM" });
      expect(await __test.clearProfileLock(f.dir, host)).toBe(true);
      expect(killed).toEqual([{ pid: 4242, signal: "SIGTERM" }]);
      expect(await pathExists(join(f.dir, "SingletonLock"))).toBe(false);
    } finally {
      await f.cleanup();
    }
  });

  it("reports failure and keeps the lock when the owner survives SIGKILL", async () => {
    const f = await fixture("ego-darwin-lock-");
    try {
      await f.lockFiles();
      const rows = [
        {
          pid: 4242,
          command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${f.dir}`,
        },
      ];
      const { host, killed } = darwinHost(rows, new Set([4242]), { dieOn: "never" });
      expect(await __test.clearProfileLock(f.dir, host)).toBe(false);
      expect(killed).toEqual([
        { pid: 4242, signal: "SIGTERM" },
        { pid: 4242, signal: "SIGKILL" },
      ]);
      // Deleting the lock of a browser that outlived SIGKILL is what #125 is;
      // it must stay so the survivor can still be found and signalled.
      expect(await pathExists(join(f.dir, "SingletonLock"))).toBe(true);
    } finally {
      await f.cleanup();
    }
  });

  it("falls back to the lock pid when the process table cannot be read", async () => {
    const f = await fixture("ego-darwin-lock-");
    try {
      await f.lockFiles();
      // A lock naming a dead pid is stale and safe to clear.
      const stale = darwinHost([], new Set(), { listing: "none", readlinkTarget: "MacBook-Pro.local-4242" });
      expect(await __test.clearProfileLock(f.dir, stale.host)).toBe(true);
      expect(stale.killed).toEqual([]);
      expect(await pathExists(join(f.dir, "SingletonLock"))).toBe(false);

      await f.lockFiles();
      // A lock naming a live pid is refused: without the table there is no
      // exact command line to match, so nothing may be signalled or removed.
      const live = darwinHost([], new Set([4242]), { listing: "none", readlinkTarget: "MacBook-Pro.local-4242" });
      expect(await __test.clearProfileLock(f.dir, live.host)).toBe(false);
      expect(live.killed).toEqual([]);
      expect(await pathExists(join(f.dir, "SingletonLock"))).toBe(true);
    } finally {
      await f.cleanup();
    }
  });

  it("clears a stale lock even when it names a live unrelated pid", async () => {
    // The pid the symlink names is only a hint: pid reuse leaves it pointing at
    // an unrelated live process. The listing is the authority, and this pid's
    // command line does not match, so the lock is stale and only it is removed.
    const f = await fixture("ego-darwin-lock-");
    try {
      await f.lockFiles();
      const rows = [{ pid: 4242, command: `/usr/sbin/syslogd --unrelated` }];
      const { host, killed } = darwinHost(rows, new Set([4242]), { readlinkTarget: "MacBook-Pro.local-4242" });
      expect(await __test.clearProfileLock(f.dir, host)).toBe(true);
      expect(killed).toEqual([]);
      expect(await pathExists(join(f.dir, "SingletonLock"))).toBe(false);
    } finally {
      await f.cleanup();
    }
  });
});

describe("reapOrphanedBrowsers on darwin (#125)", () => {
  it("SIGTERMs browsers of deleted profiles and leaves everything else alone", async () => {
    const f = await fixture("ego-darwin-reap-");
    try {
      const existing = join(f.dir, "existing");
      await mkdir(existing);
      const gone = join(f.dir, "gone"); // never created
      const rows = [
        {
          pid: 100,
          command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --class=ego-lite-linux --user-data-dir=${gone}`,
        },
        {
          pid: 200,
          command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --class=ego-lite-linux --user-data-dir=${existing}`,
        },
        {
          pid: 300,
          command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --class=ego-lite-linux --user-data-dir=${__test.PROFILE_DIR}`,
        },
        {
          pid: 400,
          command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${gone}`,
        },
        {
          pid: 500,
          command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper --type=renderer --class=ego-lite-linux --user-data-dir=${gone}`,
        },
        { pid: process.pid, command: `/usr/bin/node chrome.mjs --class=ego-lite-linux --user-data-dir=${gone}` },
      ];
      const { host, killed } = darwinHost(rows, new Set([100, 200, 300, 400, 500, process.pid]), {
        dieOn: "never",
      });
      expect(await __test.reapOrphanedBrowsers(host)).toBe(1);
      expect(killed).toEqual([{ pid: 100, signal: "SIGTERM" }]);
    } finally {
      await f.cleanup();
    }
  });

  it("reaps nothing when the process table cannot be read", async () => {
    const { host, killed } = darwinHost([], new Set(), { listing: "none" });
    expect(await __test.reapOrphanedBrowsers(host)).toBe(0);
    expect(killed).toEqual([]);
  });
});

describe("stopBrowser keeps the state file while the browser lives (#123, #125)", () => {
  async function stopFixture() {
    const dir = await mkdtemp(join(tmpdir(), "ego-stop-"));
    const stateFile = join(dir, "browser.json");
    await writeFile(stateFile, JSON.stringify({ pid: 4242 }));
    return {
      dir,
      stateFile,
      cleanup: async () => rm(dir, { recursive: true, force: true }),
    };
  }

  // A linux host keeps clearProfileLock on the no-op generic branch, so these
  // tests stay hermetic: no process table, no real signals, temp dirs only.
  function linuxHost(killed: KillRecord[], kill: (pid: number, signal: string) => void, isAlive: () => boolean) {
    return {
      platform: "linux",
      capture: async () => null,
      readlink: async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      kill,
      isAlive,
      sleep: async () => {},
    };
  }

  it("keeps browser.json when the browser survives the SIGTERM", async () => {
    const f = await stopFixture();
    try {
      const killed: KillRecord[] = [];
      const host = linuxHost(
        killed,
        (pid, signal) => killed.push({ pid, signal }),
        () => true, // the browser shrugs off both the polite close and the SIGTERM
      );
      const result = await __test.stopBrowser({ stateFile: f.stateFile, profileDir: f.dir, host, termWaitMs: 50 });
      expect(result).toBe(false);
      expect(killed).toEqual([{ pid: 4242, signal: "SIGTERM" }]);
      // The state file is the only handle left on the survivor; it must stay
      // so a later launch or --stop can still find and kill it.
      expect(JSON.parse(await readFile(f.stateFile, "utf8"))).toEqual({ pid: 4242 });
    } finally {
      await f.cleanup();
    }
  });

  it("removes browser.json after a confirmed stop", async () => {
    const f = await stopFixture();
    try {
      let alive = true;
      const killed: KillRecord[] = [];
      const host = linuxHost(
        killed,
        (pid, signal) => {
          killed.push({ pid, signal });
          if (signal === "SIGTERM") alive = false; // the SIGTERM takes
        },
        () => alive,
      );
      const result = await __test.stopBrowser({ stateFile: f.stateFile, profileDir: f.dir, host, termWaitMs: 500 });
      expect(result).toBe(true);
      expect(killed).toEqual([{ pid: 4242, signal: "SIGTERM" }]);
      expect(await pathExists(f.stateFile)).toBe(false);
    } finally {
      await f.cleanup();
    }
  });

  it("forgets a browser the SIGTERM reports already gone", async () => {
    const f = await stopFixture();
    try {
      const host = linuxHost(
        [],
        () => {
          throw Object.assign(new Error("no such process"), { code: "ESRCH" });
        },
        () => true,
      );
      const result = await __test.stopBrowser({ stateFile: f.stateFile, profileDir: f.dir, host, termWaitMs: 50 });
      expect(result).toBe(true);
      expect(await pathExists(f.stateFile)).toBe(false);
    } finally {
      await f.cleanup();
    }
  });
});
