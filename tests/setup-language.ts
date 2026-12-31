/**
 * The suite was written against the Chinese agent texts. Pin the system locale so
 * it reads them on every machine; tests/language.test.ts covers the English side.
 */
import { setLanguageForTests } from '../src/language.ts'

setLanguageForTests('auto', 'zh-CN')
