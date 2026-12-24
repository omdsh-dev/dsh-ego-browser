/**
 * Compatibility declaration in `package.json`.
 *
 * The host's gate (`@deepseek-ai/dsh-app-boot`, `unmetRequirements`) reads a
 * plugin's own top-level `engines.dsh` first and, when that key exists, ignores
 * `peerDependencies` entirely. Without it the verdict falls through to every
 * `@deepseek-ai/dsh-*` peer, which makes the support window an accident of
 * dependency bookkeeping rather than a statement.
 *
 * The range stays open-ended on purpose. The plugin feature-detects every host
 * capability it uses (`systemPrompt.section`, `agents.turnBoundaryOf`, optional
 * slot declarations), so an upper bound would not prevent a crash — it would
 * only hard-block every future host version until the next plugin release.
 *
 * `tests/manifest-consistency.test.ts` pins the version pair; this file pins the
 * compatibility range and the legacy block that older hosts still read.
 *
 * The comparator is hand-rolled: the plugin ships no semver dependency, and a
 * test is the wrong place to start depending on one through a hoisted
 * transitive copy.
 */
import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'

interface Manifest {
  name?: string
  engines?: Record<string, unknown>
  dsh?: { engines?: Record<string, unknown> }
  peerDependencies?: Record<string, string>
}

const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as Manifest

/** The oldest host the plugin still claims to support. */
const MINIMUM_HOST = '0.1.2-rc.1'
/** Hosts the current release was actually exercised against. */
const VERIFIED_HOSTS = ['0.2.2-rc.5', '0.2.3-alpha.2', '0.3.0-alpha.1', '0.3.0-rc.4', '0.4.0-alpha.1']

/**
 * The only shape `engines.dsh` is expected to have: one inclusive lower bound.
 * Pinning the shape here means a future edit to something this helper cannot
 * evaluate fails loudly instead of silently passing.
 */
const LOWER_BOUND = /^>=\s*(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/

interface ParsedVersion {
  numbers: [number, number, number]
  prerelease: string[]
}

function parseVersion(value: string): ParsedVersion {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value.trim())
  if (match === null) throw new Error(`not a semantic version: ${value}`)
  return {
    numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

/** SemVer precedence: a prerelease sorts below the release it belongs to. */
function compareVersions(left: ParsedVersion, right: ParsedVersion): number {
  for (let i = 0; i < 3; i++) {
    if (left.numbers[i] !== right.numbers[i]) return left.numbers[i] - right.numbers[i]
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0
  if (left.prerelease.length === 0) return 1
  if (right.prerelease.length === 0) return -1
  for (let i = 0; i < Math.max(left.prerelease.length, right.prerelease.length); i++) {
    const a = left.prerelease[i]
    const b = right.prerelease[i]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (a === b) continue
    const aNumeric = /^\d+$/.test(a)
    const bNumeric = /^\d+$/.test(b)
    if (aNumeric && bNumeric) return Number(a) - Number(b)
    if (aNumeric) return -1
    if (bNumeric) return 1
    return a < b ? -1 : 1
  }
  return 0
}

/** Whether `version` sits at or above the range's inclusive lower bound. */
function admits(version: string, range: string): boolean {
  const bound = LOWER_BOUND.exec(range.trim())
  if (bound === null) throw new Error(`engines.dsh is not a lower-bound range: ${range}`)
  const minimum = parseVersion(`${bound[1]}.${bound[2]}.${bound[3]}${bound[4] ? `-${bound[4]}` : ''}`)
  return compareVersions(parseVersion(version), minimum) >= 0
}

const enginesDsh = (): string => {
  const value = pkg.engines?.dsh
  expect(typeof value, 'package.json engines.dsh must be a string').toBe('string')
  return value as string
}

describe('package.json engines.dsh', () => {
  it('declares the host requirement at the top level, where the gate reads it', () => {
    expect(pkg.engines).toBeTruthy()
    expect(enginesDsh().trim()).not.toBe('')
  })

  it('admits every host in the tested matrix', () => {
    for (const version of VERIFIED_HOSTS) {
      expect(admits(version, enginesDsh()), `engines.dsh must admit ${version}`).toBe(true)
    }
  })

  it('keeps the oldest supported host inside the range', () => {
    expect(admits(MINIMUM_HOST, enginesDsh())).toBe(true)
  })

  it('does not lock out the next minor host', () => {
    // An upper bound turns every future host into an install-time
    // incompatibility that needs an exact-version exemption. The plugin probes
    // capabilities instead, so the range must stay open.
    expect(engineDshHasNoUpperBound()).toBe(true)
    expect(
      admits('0.4.0-alpha.1', enginesDsh()),
      'engines.dsh must not exclude a future 0.4 host',
    ).toBe(true)
  })

  it('agrees with the legacy dsh.engines block older hosts read', () => {
    const legacy = pkg.dsh?.engines?.dsh
    expect(typeof legacy, 'dsh.engines.dsh must stay declared').toBe('string')
    expect(legacy).toBe(enginesDsh())
  })

  it('is a range this test can evaluate', () => {
    expect(LOWER_BOUND.test(enginesDsh().trim())).toBe(true)
  })
})

function engineDshHasNoUpperBound(): boolean {
  return !/[<>]=?\s*\d/.test(enginesDsh().replace(/^>=/, ''))
}
