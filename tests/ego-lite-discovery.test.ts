/**
 * Locating the official ego lite install (issue #132).
 *
 * Discovery has to be injectable: the machine that runs CI has no `Citro Labs`
 * directory, and the machine that has one has a version directory whose name
 * changes with every update.
 */
import { describe, expect, it } from 'vitest'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  compareVersionNames,
  discoverEgoLiteBinary,
  versionDirectories,
  bridgeScriptPath,
  packageRootFromModuleUrl,
} from '../src/ego-lite.ts'

const WIN_BASE = 'C:\\Program Files'
const APP_DIR = WIN_BASE + '\\Citro Labs\\ego lite\\Application'

function fakeFs(existing: readonly string[], entries: Record<string, string[]> = {}) {
  return {
    exists: (path: string) => existing.includes(path),
    readDir: (path: string) => {
      const found = entries[path]
      if (found === undefined) throw new Error(`ENOENT: ${path}`)
      return found
    },
  }
}

describe('ego lite version directories (#132)', () => {
  it('orders version names numerically, not lexicographically', () => {
    expect(compareVersionNames('0.10.0', '0.9.9')).toBeGreaterThan(0)
    expect(compareVersionNames('0.6.5.30', '0.6.5.9')).toBeGreaterThan(0)
    expect(compareVersionNames('0.6.5.30', '0.6.5.30')).toBe(0)
  })

  it('keeps only version-shaped entries, newest first, and drops Current', () => {
    expect(versionDirectories(['0.6.5.9', 'Current', 'SetupMetrics', '0.6.5.30', '0.10.0'])).toEqual([
      '0.10.0',
      '0.6.5.30',
      '0.6.5.9',
    ])
  })
})

describe('discoverEgoLiteBinary (#132)', () => {
  it('picks the newest installed version on Windows', () => {
    const fs = fakeFs(
      [
        `${APP_DIR}\\0.6.5.9\\ego-browser.exe`,
        `${APP_DIR}\\0.6.5.30\\ego-browser.exe`,
      ],
      { [APP_DIR]: ['0.6.5.9', 'Current', '0.6.5.30'] },
    )
    expect(discoverEgoLiteBinary({ platform: 'win32', env: { ProgramFiles: WIN_BASE }, ...fs })).toBe(
      `${APP_DIR}\\0.6.5.30\\ego-browser.exe`,
    )
  })

  it('skips a version directory that has no CLI inside it', () => {
    const fs = fakeFs([`${APP_DIR}\\0.6.5.9\\ego-browser.exe`], {
      [APP_DIR]: ['0.6.5.30', '0.6.5.9'],
    })
    expect(discoverEgoLiteBinary({ platform: 'win32', env: { ProgramFiles: WIN_BASE }, ...fs })).toBe(
      `${APP_DIR}\\0.6.5.9\\ego-browser.exe`,
    )
  })

  it('falls back to a flat layout and to Program Files (x86)', () => {
    const flat = fakeFs([`${APP_DIR}\\ego-browser.exe`], { [APP_DIR]: [] })
    expect(discoverEgoLiteBinary({ platform: 'win32', env: { ProgramFiles: WIN_BASE }, ...flat })).toBe(
      `${APP_DIR}\\ego-browser.exe`,
    )
    const x86Dir = 'C:\\Program Files (x86)\\Citro Labs\\ego lite\\Application'
    const x86 = fakeFs([`${x86Dir}\\0.6.5.30\\ego-browser.exe`], { [x86Dir]: ['0.6.5.30'] })
    expect(
      discoverEgoLiteBinary({
        platform: 'win32',
        env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
        ...x86,
      }),
    ).toBe(`${x86Dir}\\0.6.5.30\\ego-browser.exe`)
  })

  it('returns undefined on a machine without ego lite', () => {
    const fs = fakeFs([], {})
    expect(discoverEgoLiteBinary({ platform: 'win32', env: { ProgramFiles: WIN_BASE }, ...fs })).toBeUndefined()
    expect(discoverEgoLiteBinary({ platform: 'darwin', env: {}, ...fs })).toBeUndefined()
    expect(discoverEgoLiteBinary({ platform: 'linux', env: {}, ...fs })).toBeUndefined()
  })

  it('looks at the macOS app bundle and the usual Linux prefixes', () => {
    const mac = fakeFs(['/Applications/ego lite.app/Contents/MacOS/ego-browser'], {})
    expect(discoverEgoLiteBinary({ platform: 'darwin', env: {}, ...mac })).toBe(
      '/Applications/ego lite.app/Contents/MacOS/ego-browser',
    )
    const linux = fakeFs(['/opt/ego lite/ego-browser'], {})
    expect(discoverEgoLiteBinary({ platform: 'linux', env: {}, ...linux })).toBe('/opt/ego lite/ego-browser')
  })
})

describe('bridge path resolution (#132)', () => {
  it('places the bridge in bin/ under the package root', () => {
    const root = resolve('/plugin')
    expect(bridgeScriptPath(root)).toBe(join(root, 'bin', 'ego-lite-bridge.mjs'))
    // Windows roots keep working because the join is path-native.
    if (process.platform === 'win32') {
      expect(bridgeScriptPath('C:\\plugin')).toBe('C:\\plugin\\bin\\ego-lite-bridge.mjs')
    }
  })

  it('derives the package root from the loaded module URL', () => {
    // Both the built bundle and the TS source sit one level below the root.
    const root = packageRootFromModuleUrl(pathToFileURL(join('/plugin', 'lib', 'index.js')).href)
    expect(root.replace(/\\/g, '/')).toMatch(/\/plugin\/?$/)
  })
})
