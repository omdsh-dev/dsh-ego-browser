/**
 * Regression guard for the plugin manifest `icon`.
 *
 * DSH reads `icon` from package.json and accepts only a package-relative path.
 * `iconOf()` rejects absolute paths and any URI scheme:
 *
 *   if (isAbsolute(icon) || win32.isAbsolute(icon) || /^[A-Za-z][A-Za-z\d+.-]*:/u.test(icon))
 *     throw new Error(`${manifestPath}: icon must be a relative file path`)
 *
 * 0.16.0 shipped `data:image/png;base64,...` (commit 8adcd70) to satisfy the
 * DS Bot card, which broke DSH metadata ("Plugin metadata for
 * dsh-ego-browser: ... icon must be a relative file path", issues #126/#127).
 * A data URI is legal npm metadata, so the release flow never noticed; only the
 * DSH host fails at load time.
 *
 * This test encodes the host-side contract from the plugin side, so a future
 * "inline the icon" change fails here instead of in users' installs.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve, relative, sep, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { icon?: unknown };

/** Mirrors the DSH host validator so the constraint is enforced here first. */
const ICON_MEDIA_TYPES = new Map([
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
]);
const MAX_ICON_BYTES = 256 * 1024;

describe("package.json plugin icon", () => {
  it("is a relative file path, not a URI scheme", () => {
    const icon = manifest.icon;
    expect(typeof icon, "icon must be a string").toBe("string");
    const value = icon as string;
    expect(
      /^[A-Za-z][A-Za-z\d+.-]*:/u.test(value),
      "icon must not use a URI scheme (e.g. data:) — DSH rejects it",
    ).toBe(false);
    expect(isAbsolute(value), "icon must be relative to package.json").toBe(false);
  });

  it("stays inside the package and is an accepted image type within 256 KiB", () => {
    const value = manifest.icon as string;
    const target = resolve(root, value);
    const local = relative(root, target);
    expect(local === ".." || local.startsWith(`..${sep}`), "icon must remain inside the package").toBe(false);
    expect(ICON_MEDIA_TYPES.has(extname(target).toLowerCase()), "icon must be svg/png/jpeg/webp").toBe(true);
    expect(statSync(target).isFile(), "icon must be a regular file").toBe(true);
    expect(statSync(target).size, "icon must be <= 256 KiB").toBeLessThanOrEqual(MAX_ICON_BYTES);
  });
});
