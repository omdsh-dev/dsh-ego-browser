import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

const read = (name: string): string => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const pkg = JSON.parse(read("package.json")) as { name: string; version: string; icon?: string };
const manifest = JSON.parse(read("dsh-plugin.json")) as { id: string; version: string };
const changelog = read("CHANGELOG.md");

/**
 * `package.json` and `dsh-plugin.json` carry the version independently, and a
 * release that bumps only the first ships a package whose manifest lies about
 * itself. That happened at 0.8.4 and again at 0.8.6, so the pair is pinned here
 * rather than left to the release checklist.
 */
describe("release manifests agree", () => {
  it("pins the same version in package.json and dsh-plugin.json", () => {
    expect(manifest.version).toBe(pkg.version);
  });

  it("keeps a semver release version", () => {
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  });

  it("documents the current version in the changelog", () => {
    expect(changelog).toContain(`## [${pkg.version}]`);
  });

  it("names the plugin consistently across the manifests", () => {
    expect(manifest.id).toBe(pkg.name);
  });
});

/**
 * DSH 0.2.1 reads `package.json#icon` as a package-relative file path; an
 * absolute path or a URI scheme (including the inline `data:` icon shipped in
 * 0.16.0) fails the metadata reader with "icon must be a relative file path"
 * and surfaces on the plugin card as 包元信息错误.
 */
describe("plugin display icon", () => {
  it("declares a package-relative icon file DSH accepts", () => {
    const icon = pkg.icon;
    expect(typeof icon).toBe("string");
    if (typeof icon !== "string") return;
    expect(icon).not.toMatch(/^[A-Za-z][A-Za-z\d+.-]*:/u);
    expect(isAbsolute(icon)).toBe(false);
    const file = fileURLToPath(new URL(`../${icon}`, import.meta.url));
    expect(existsSync(file)).toBe(true);
    expect([".svg", ".png", ".jpg", ".jpeg", ".webp"]).toContain(extname(file).toLowerCase());
    expect(statSync(file).size).toBeLessThanOrEqual(256 * 1024);
  });
});
