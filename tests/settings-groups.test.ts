/**
 * Grouped settings drawer (settings.section form).
 *
 * The flat 23-field form was hard to scan; the settings page now shows seven
 * category cards and opens each category in a right-side drawer. These tests
 * pin the source-level invariants that are easy to lose:
 *  - every ResolvedConfig key is reachable in exactly one group and has a
 *    field spec (the old form silently omitted 8 keys);
 *  - the gateway allow-list accepts those keys (otherwise the drawer's Save
 *    reports ok but the HTTP layer drops them);
 *  - the drawer is an accessible dialog and the saved/dirty state is shared.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const client = readFileSync(new URL('../src/client/index.ts', import.meta.url), 'utf8')
const config = readFileSync(new URL('../src/config.ts', import.meta.url), 'utf8')
const gateway = readFileSync(new URL('../src/gateway.ts', import.meta.url), 'utf8')

function between(start: string, end: string, from = client): string {
  const a = from.indexOf(start)
  expect(a, `missing ${start}`).toBeGreaterThan(-1)
  const b = from.indexOf(end, a + start.length)
  expect(b, `missing ${end}`).toBeGreaterThan(a)
  return from.slice(a, b)
}

/** The keys of the `prefs` schema object in config.ts = every ResolvedConfig key. */
function prefKeys(): string[] {
  const block = between('const prefs = {', '\n}\n\n// `.volatile()`', config)
  const keys: string[] = []
  for (const line of block.split('\n')) {
    const m = /^\s{2}([a-zA-Z][a-zA-Z0-9]*):/.exec(line)
    if (m) keys.push(m[1]!)
  }
  return keys
}

function groupKeys(): string[] {
  const groups = between('var SETTINGS_GROUPS = [', '\n\t\tfunction settingsGroupKeys', client)
  const keys: string[] = []
  for (const m of groups.matchAll(/keys: \[([^\]]*)\]/g)) {
    for (const q of m[1]!.matchAll(/'([^']+)'/g)) keys.push(q[1]!)
  }
  return keys
}

describe('settings groups cover the whole schema', () => {
  it('every prefs key is in exactly one group', () => {
    const prefs = prefKeys()
    const keys = groupKeys()
    expect(prefs.length).toBe(35)
    expect(keys.slice().sort()).toEqual(prefs.slice().sort())
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('every key has a field spec in the client', () => {
    for (const key of prefKeys()) {
      expect(client, `SETTINGS_FIELDS missing ${key}`).toMatch(new RegExp(`^\\t\\t\\t${key}: \\{`, 'm'))
    }
  })

  it('defines seven top-level groups, each with a title and description label', () => {
    const groups = between('var SETTINGS_GROUPS = [', '\n\t\tfunction settingsGroupKeys', client)
    expect([...groups.matchAll(/id: '[a-z]+'/g)].map((m) => m[0])).toEqual([
      "id: 'general'", "id: 'browser'", "id: 'session'", "id: 'lifecycle'", "id: 'capture'", "id: 'viewport'", "id: 'data'",
    ])
    for (const id of ['general', 'browser', 'session', 'lifecycle', 'capture', 'viewport', 'data']) {
      // zh + en dictionaries both define cat<Name> and cat<Name>Desc
      const cap = id[0]!.toUpperCase() + id.slice(1)
      expect(client.match(new RegExp(`cat${cap}: '`, 'g'))?.length, `cat${cap}`).toBe(2)
      expect(client.match(new RegExp(`cat${cap}Desc: '`, 'g'))?.length, `cat${cap}Desc`).toBe(2)
    }
  })

  it('includes the 8 keys the flat form used to omit', () => {
    const keys = groupKeys()
    for (const key of [
      'tuiAutoOpenPanel', 'sessionScopedSpaces', 'rulesPrompt', 'trajectory', 'recordText',
      'viewportWidth', 'viewportHeight', 'deviceScaleFactor',
    ]) {
      expect(keys).toContain(key)
    }
  })
})

describe('gateway allow-list follows the schema', () => {
  it('accepts every key the grouped form can edit, except the local-only ones', () => {
    const allowed = between('const ALLOWED_KEYS = new Set<string>([', '])', gateway)
    const localOnly = between('const LOCAL_ONLY_SETTING_KEYS = new Set<string>([', '])', gateway)
    for (const key of prefKeys()) {
      if (localOnly.includes(`'${key}'`)) continue
      expect(allowed, `ALLOWED_KEYS missing ${key}`).toContain(`'${key}'`)
    }
  })

  it('covers the new grouped keys added for the drawer', () => {
    for (const key of [
      'sessionScopedSpaces', 'rulesPrompt', 'tuiAutoOpenPanel', 'trajectory', 'recordText',
      'viewportWidth', 'viewportHeight', 'deviceScaleFactor',
    ]) {
      expect(gateway).toContain(`'${key}'`)
    }
  })
})

describe('grouped settings drawer contract', () => {
  it('shows a category card per group and opens a dialog drawer', () => {
    expect(client).toContain("className: 'dsh-ego-cat-grid'")
    expect(client).toContain('SETTINGS_GROUPS.map(function (group)')
    expect(client).toContain("'aria-haspopup': 'dialog'")
    expect(client).toContain("role: 'dialog'")
    expect(client).toContain("'aria-modal': 'true'")
    expect(client).toContain('EgoSettingsDrawer')
  })

  it('closes the drawer with Escape, the close button and the mask', () => {
    const drawer = between('function EgoSettingsDrawer(props) {', '\n\t\tfunction EgoBrowserForm(props) {', client)
    expect(drawer).toContain("if (e.key === 'Escape') { e.stopPropagation(); props.onClose() }")
    expect(drawer).toContain("className: 'dsh-ego-drawer__mask'")
    expect(drawer).toContain('onClick: props.onClose')
    expect(drawer).toContain("t('drawerClose')")
  })

  it('marks dirty groups and keeps one shared draft across drawers', () => {
    expect(client).toContain("t('changedCount').replace('{n}', String(changed))")
    expect(client).toContain('s.changedKeys = Array.from(self.staged.keys())')
    expect(client).toContain('var changedKeys = state.changedKeys || []')
  })

  it('styles the drawer with the host theme tokens and reduced-motion support', () => {
    expect(client).toContain('.dsh-ego-drawer{position:fixed;inset:0;z-index:30;display:flex;justify-content:flex-end}')
    expect(client).toContain('@media(prefers-reduced-motion:reduce){.dsh-ego-drawer__panel{animation:none}}')
    expect(client).toContain('--dsw-alias-bg-layer-2')
  })
})
