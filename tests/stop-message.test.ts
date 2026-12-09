import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
// @ts-expect-error runtime chrome.mjs is plain ESM without a .d.ts
import { stopMessage } from "../runtime/ego-linux/src/chrome.mjs";

/**
 * #125 changed stopBrowser() so `false` means either "nothing was running" or
 * "a browser survived the graceful close and the SIGTERM". --stop must not
 * claim a lock was cleared when one was deliberately left in place, so the
 * message is chosen from the stop result plus browserStatus().running.
 */
describe("stopMessage (#125)", () => {
  it("reports a confirmed stop", () => {
    expect(stopMessage(true, false)).toBe(
      "backing browser stopped; the next run launches a fresh one",
    );
  });

  it("prefers a confirmed stop even if a probe still sees the browser", () => {
    expect(stopMessage(true, true)).toBe(
      "backing browser stopped; the next run launches a fresh one",
    );
  });

  it("reports that nothing was running", () => {
    expect(stopMessage(false, false)).toBe(
      "no backing browser was running; profile lock cleared",
    );
  });

  it("reports a survivor instead of claiming the lock was cleared", () => {
    expect(stopMessage(false, true)).toBe(
      "the backing browser did not exit; its state file is kept so the next --stop can find it",
    );
  });

  it("wires browserStatus().running into the --stop output", async () => {
    const binSource = await readFile(
      new URL("../runtime/ego-linux/bin/ego-browser.mjs", import.meta.url),
      "utf8",
    );
    expect(binSource).toMatch(/stopMessage\(stopped, status\.running\)/);
  });
});
