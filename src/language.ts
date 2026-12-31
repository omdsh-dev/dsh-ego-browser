/**
 * src/language.ts: which language the plugin speaks.
 *
 * One setting (`language`) covers both readers: the person (settings page and
 * watch panel, see src/client/index.ts) and the agent (failure hints, operating
 * rules, `ego_help`, snapshot diff summaries).
 *
 * `auto` picks per surface what can be detected there. The page follows DSH's
 * own language. The host half has no page, so it follows the locale of the
 * operating system: a Chinese system reads exactly the text it always read, and
 * every other system gets English instead of hints it may not understand.
 */

export type Language = 'en' | 'zh'
export type LanguageSetting = 'auto' | Language

export const LANGUAGE_SETTINGS: readonly LanguageSetting[] = ['auto', 'en', 'zh']

export function normalizeLanguageSetting(value: unknown): LanguageSetting {
  return LANGUAGE_SETTINGS.includes(value as LanguageSetting) ? (value as LanguageSetting) : 'auto'
}

function systemLocale(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale
  } catch {
    return ''
  }
}

/** `zh`, `zh-CN`, `zh_TW.UTF-8` and friends are Chinese; everything else is English. */
export function languageOfLocale(locale: string | undefined | null): Language {
  return /^zh(?![a-z])/i.test(String(locale ?? '')) ? 'zh' : 'en'
}

let readSetting: () => unknown = () => 'auto'
let readLocale: () => string = systemLocale

/** Bind the live setting; read on every text, so a change applies to the next tool call. */
export function bindLanguageSetting(read: () => unknown): void {
  readSetting = read
}

/** Test hook: pin the setting and the system locale, or restore the defaults. */
export function setLanguageForTests(setting?: LanguageSetting, locale?: string): void {
  readSetting = () => setting ?? 'auto'
  readLocale = locale === undefined ? systemLocale : () => locale
}

/** The language of text an agent reads. */
export function agentLanguage(): Language {
  let setting: LanguageSetting = 'auto'
  try {
    setting = normalizeLanguageSetting(readSetting())
  } catch {
    /* a settings service that is going away must not break a tool result */
  }
  return setting === 'auto' ? languageOfLocale(readLocale()) : setting
}

/** The variant for the current agent language. */
export function pickText<T>(texts: Readonly<Record<Language, T>>): T {
  return texts[agentLanguage()]
}
