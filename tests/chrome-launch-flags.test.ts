import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";

const CHROME_URL = new URL("../runtime/ego-linux/src/chrome.mjs", import.meta.url).href;
const SCALE_FLAG = "--force-device-scale-factor=1";

/**
 * LAUNCH_FLAGS is computed when the runtime module loads from the host's
 * process.platform. Read it in a fresh Node process with the platform pinned,
 * so the test checks the real flags launch() uses for each OS from any host.
 */
function launchFlagsFor(platform: "darwin" | "linux" | "win32"): string[] {
  const script = `
    Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)}, configurable: true });
    const { __test } = await import(${JSON.stringify(CHROME_URL)});
    process.stdout.write(JSON.stringify(__test.LAUNCH_FLAGS));
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    encoding: "utf8",
    env: { ...process.env, EGO_LINUX_USE_MOCK_KEYCHAIN: "" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`chrome.mjs import exited with ${result.status}: ${result.stderr}`);
  }
  return JSON.parse(result.stdout);
}

describe("runtime chrome.mjs (platform device scale)", () => {
  it("does not force DPR=1 on macOS, so Retina keeps its native backing scale", () => {
    const flags = launchFlagsFor("darwin");
    expect(flags).not.toContain(SCALE_FLAG);
    // Dropping the scale override must not change the logical window size.
    expect(flags).toContain("--window-size=1280,900");
    expect(flags).toContain("--no-startup-window");
  });

  for (const platform of ["linux", "win32"] as const) {
    it(`still forces DPR=1 on ${platform} to keep the CSS viewport at 1280px`, () => {
      expect(launchFlagsFor(platform)).toContain(SCALE_FLAG);
    });
  }
});
