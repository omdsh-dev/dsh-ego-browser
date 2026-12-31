/**
 * One setting, two readers: the texts an agent reads follow `language`, and with
 * `auto` the locale of the system.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolveConfig } from '../src/config.ts'
import { classifyEgoFailure } from '../src/errors.ts'
import { EGO_HELP_TEXTS_EN } from '../src/help-en.ts'
import { EGO_HELP_DOCS, egoHelpText, renderEgoHelpList } from '../src/help.ts'
import { agentLanguage, bindLanguageSetting, languageOfLocale, normalizeLanguageSetting, setLanguageForTests } from '../src/language.ts'
import { EGO_RULES_TEXT, EGO_RULES_TEXT_EN, noteEgoToolUse, resetEgoRulesForTests, rulesTextForContext } from '../src/rules.ts'
import { SnapshotCache, diffSnapshots } from '../src/snapshot-diff.ts'

const CHINESE = /[\u4e00-\u9fff]/

afterEach(() => {
  setLanguageForTests('auto', 'zh-CN')
  resetEgoRulesForTests()
})

describe('language setting', () => {
  it('accepts auto, en and zh; anything else is auto', () => {
    expect(resolveConfig({}).language).toBe('auto')
    expect(resolveConfig({ language: 'en' }).language).toBe('en')
    expect(resolveConfig({ language: 'zh' }).language).toBe('zh')
    for (const value of ['de', '', null, 1, {}]) expect(normalizeLanguageSetting(value)).toBe('auto')
  })

  it('reads Chinese locales as Chinese and everything else as English', () => {
    for (const locale of ['zh', 'zh-CN', 'zh-Hant-TW', 'zh_CN.UTF-8', 'ZH-HK']) expect(languageOfLocale(locale), locale).toBe('zh')
    for (const locale of ['en-US', 'en-US-POSIX', 'el-GR', 'zha', '', undefined, null]) expect(languageOfLocale(locale), String(locale)).toBe('en')
  })

  it('auto follows the system, a chosen language wins, and an edit applies at once', () => {
    setLanguageForTests('auto', 'en-US')
    expect(agentLanguage()).toBe('en')
    setLanguageForTests('zh', 'en-US')
    expect(agentLanguage()).toBe('zh')
    let setting = 'en'
    bindLanguageSetting(() => setting)
    expect(agentLanguage()).toBe('en')
    setting = 'zh'
    expect(agentLanguage()).toBe('zh')
  })

  it('survives a settings service that throws while it goes away', () => {
    setLanguageForTests('auto', 'en-US')
    bindLanguageSetting(() => { throw new Error('unloading') })
    expect(agentLanguage()).toBe('en')
  })
})

describe('agent texts', () => {
  it('has every help topic in both languages, English without Chinese', () => {
    expect(Object.keys(EGO_HELP_TEXTS_EN).sort()).toEqual(Object.keys(EGO_HELP_DOCS).sort())
    setLanguageForTests('en')
    for (const name of Object.keys(EGO_HELP_DOCS)) {
      expect(egoHelpText(name).length, name).toBeGreaterThan(40)
      expect(egoHelpText(name), name).not.toMatch(CHINESE)
    }
    expect(renderEgoHelpList({ platform: 'linux' })).not.toMatch(CHINESE)
    setLanguageForTests('zh')
    expect(egoHelpText('overview')).toBe(EGO_HELP_DOCS.overview!.text)
  })

  it('names the same tools in both versions of a topic', () => {
    const tools = (text: string): string[] => [...new Set(text.match(/\bego_[a-z_]+\b/g) ?? [])].sort()
    for (const [name, entry] of Object.entries(EGO_HELP_DOCS)) {
      for (const tool of tools(entry.text)) expect(tools(EGO_HELP_TEXTS_EN[name]!), `${name}: ${tool}`).toContain(tool)
    }
  })

  it('gives rules, failure hints and diff summaries in the chosen language', () => {
    noteEgoToolUse('s1')
    const context = { session: { id: 's1' } }
    setLanguageForTests('en')
    expect(rulesTextForContext(context)).toBe(EGO_RULES_TEXT_EN)
    expect(EGO_RULES_TEXT_EN).not.toMatch(CHINESE)
    expect(EGO_RULES_TEXT_EN.split('\n').length).toBe(EGO_RULES_TEXT.split('\n').length)
    for (const error of ['timed out', 'stale snapshot', 'element not found', 'user is controlling', 'net::ERR_FAILED', 'whatever']) {
      expect(classifyEgoFailure('ego_click', error).hint, error).not.toMatch(CHINESE)
    }
    expect(diffSnapshots('a\nb', 'a\nc').summary).not.toMatch(CHINESE)
    setLanguageForTests('zh')
    expect(rulesTextForContext(context)).toBe(EGO_RULES_TEXT)
    expect(classifyEgoFailure('ego_click', 'timed out').hint).toMatch(CHINESE)
  })

  it('keeps the class usable without a language bound', () => {
    expect(new SnapshotCache()).toBeTruthy()
  })
})

describe('page', () => {
  const client = readFileSync(new URL('../src/client/index.ts', import.meta.url), 'utf8')
  it('decides the language when a text is read, not once at load', () => {
    expect(client).toContain('watchDict[egoLanguage()]')
    expect(client).not.toContain('_egoLocale')
  })
  it('registers the settings texts again when the setting changes', () => {
    expect(client).toMatch(/languageSubscribe\(function \(\) \{\s+if \(typeof dispose === 'function'\) dispose\(\)\s+dispose = ctx\.locale\.register\(SETTINGS_NS, settingsDictionaries\(\)\)/)
  })
})
