/**
 * Settings-page section registration (issue #135).
 *
 * The config used to live only in the plugin page (`plugins.row.config` on
 * DSH >= 0.1.7, `settings.plugin.item` before that). Users look for it under
 * 设置 → so the plugin also registers its own `settings.section` entry, which is
 * what the settings shell lists in its left nav.
 *
 * House style for client tests in this repo is asserting the registration
 * contract against `src/client/index.ts` (see `tests/client-input.test.ts`):
 * `apply(ctx)` needs a live host (locale service, slot ledger, Remote
 * connection, DOM stylesheet injection) and a stub of it would assert the stub,
 * not the contract. The rendered section is verified against a real host
 * separately.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/client/index.ts', import.meta.url), 'utf8')

/** Everything the plugin does in response to one declared slot. */
function injectionOf(name: string): string {
  const marker = `ctx.slots.inject('${name}'`
  const start = source.indexOf(marker)
  expect(start, `missing ${marker}`).toBeGreaterThan(-1)
  const next = source.indexOf('ctx.slots.inject(', start + marker.length)
  return source.slice(start, next === -1 ? undefined : next)
}

describe('settings.section registration (#135)', () => {
  it('registers exactly one settings-page section, keyed by a host-safe id', () => {
    const block = injectionOf('settings.section')
    expect(block).toContain("name: 'settings.section'")
    expect(block).toContain("id: 'ego-browser'")
    // 40 sorts after the host's own sections (general 0, plugins 15) without
    // hard-coding a position that would jump above them later.
    expect(block).toMatch(/order:\s*40\b/)
    expect(source.match(/ctx\.slots\.inject\('settings\.section'/g) ?? []).toHaveLength(1)
  })

  it('localises the nav label through the plugin namespace', () => {
    const block = injectionOf('settings.section')
    expect(block).toContain('locale: SETTINGS_NS')
    expect(block).toMatch(/label:\s*function \(\) \{ return tSettings\('sectionNav'\) \}/)
  })

  it('hands the same config face the other two entries use to the section', () => {
    const block = injectionOf('settings.section')
    expect(block).toMatch(/inject:\s*function \(\) \{ return configFace \}/)
    expect(block).toContain('EgoBrowserSettingsSection')
  })

  it('only registers inside the slot callback, so an old host never runs it', () => {
    const total = (source.match(/name: 'settings\.section'/g) ?? []).length
    const inside = (injectionOf('settings.section').match(/name: 'settings\.section'/g) ?? []).length
    expect(total).toBe(inside)
  })

  it('adds a nav icon for the same id', () => {
    const block = injectionOf('settings.section.icon')
    expect(block).toContain("id: 'ego-browser'")
    expect(block).toContain('EgoBrowserSectionIcon')
    expect(block).toContain('ICON_AGENT_BROWSER')
  })
})

describe('settings.section body', () => {
  it('renders the shared form open, loading the snapshot when idle', () => {
    const start = source.indexOf('function EgoBrowserSettingsSection(props)')
    expect(start).toBeGreaterThan(-1)
    const body = source.slice(start, source.indexOf('function EgoBrowserConfigView', start))
    expect(body).toContain('if (state.status === \'idle\') void controller.load()')
    expect(body).toContain('h(EgoBrowserForm,')
    // The collapsed <li> card belongs to settings.plugin.item; the settings
    // pane must not render a stray list item.
    expect(body).not.toContain("h('li'")
  })

  it('degrades to a hint instead of throwing when the host passes no face', () => {
    const start = source.indexOf('function EgoBrowserSettingsSection(props)')
    const section = source.slice(start, source.indexOf('function EgoBrowserSettingsBody', start))
    expect(section).toContain("typeof props.t !== 'function'")
    expect(section).toContain('typeof props.useSnapshot !== \'function\'')
    // Hooks must not be reachable on that path: the guarded body is a child.
    expect(section).not.toContain('useSnapshot(')
    expect(section).toContain('h(EgoBrowserSettingsBody, props)')
  })
})

describe('existing config entry points stay intact', () => {
  it('keeps both plugin-row config keys registered', () => {
    expect(source).toContain("var bundles = ['@dsh-external/ego-browser', 'dsh-ego-browser']")
    expect(source).toContain("key: bundles[bi] + '#ego-browser'")
  })

  it('keeps the legacy collapsed card on settings.plugin.item', () => {
    const block = injectionOf('settings.plugin.item')
    expect(block).toContain('key: SETTINGS_NS')
    expect(block).toMatch(/order:\s*60\b/)
    expect(block).toContain('EgoBrowserCard')
  })
})

describe('nav label dictionaries', () => {
  const labels = [...source.matchAll(/sectionNav:\s*'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1])

  it('defines the label in every registered dictionary', () => {
    // register(SETTINGS_NS, { zh, en }) — exactly two dictionaries.
    expect(labels).toHaveLength(2)
    for (const label of labels) expect(label.trim()).not.toBe('')
  })

  it('translates it rather than shipping the same string twice', () => {
    expect(labels.some((label) => /[\u4e00-\u9fff]/.test(label)), 'zh label must be Chinese').toBe(true)
    expect(labels.some((label) => /^[\x20-\x7e]+$/.test(label)), 'en label must be ASCII').toBe(true)
  })
})
