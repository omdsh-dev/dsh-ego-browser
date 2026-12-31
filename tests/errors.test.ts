import { describe, it, expect } from 'vitest'
import { classifyEgoFailure, failureValue } from '../src/errors.ts'

describe('classifyEgoFailure', () => {
  it('knows a refused click, whatever the text of the page says', () => {
    const failure = classifyEgoFailure('ego_click', 'Error: NOT_CLICKABLE: nothing was clicked, <a> "Next" is covered by <div#d> "Request timed out, element not found"')
    expect(failure).toMatchObject({ code: 'NOT_CLICKABLE', actionSent: false, retry: 'reobserve' })
    expect(failure.hint).toContain('force:true')
  })

  it('treats user control as a hard stop that must not be retried', () => {
    const failure = classifyEgoFailure('ego_click', 'user is controlling this task space')
    expect(failure.code).toBe('USER_CONTROLLING')
    expect(failure.retry).toBe('never')
    expect(failure.actionSent).toBe(false)
  })

  it('marks a stale task space as retryable and not sent', () => {
    const failure = classifyEgoFailure('ego_snapshot', 'task space not found: 7')
    expect(failure.code).toBe('SPACE_STALE')
    expect(failure.retry).toBe('retry')
    expect(failure.actionSent).toBe(false)
  })

  it('classifies a cold channel as BROWSER_DOWN, not a locator failure', () => {
    const failure = classifyEgoFailure('ego_navigate', 'CDP channel is not open yet')
    expect(failure.code).toBe('BROWSER_DOWN')
    expect(failure.retry).toBe('retry')
  })

  it('classifies a missing external runtime as BROWSER_DOWN (#132)', () => {
    // A user bridge to the official ego lite CLI reports "not found" when the
    // CLI or the app is missing; the locator branch must not claim those.
    const missingCli = classifyEgoFailure(
      'ego_page_info',
      'ego-browser exited with code 1\n--- ego-browser stderr (tail) ---\nego lite CLI not found at C:/Program Files/Citro Labs/ego lite/Application/0.6.5.30/ego-browser.exe',
    )
    expect(missingCli.code).toBe('BROWSER_DOWN')
    expect(missingCli.retry).not.toBe('never')
    expect(missingCli.hint).toContain('ego lite')

    expect(classifyEgoFailure('ego_page_info', 'spawn ego-browser.exe ENOENT').code).toBe('BROWSER_DOWN')
    expect(classifyEgoFailure('ego_page_info', 'ego lite is not running').code).toBe('BROWSER_DOWN')
  })

  it('still reads a real missing element as LOCATOR_NOT_FOUND', () => {
    expect(classifyEgoFailure('ego_click', 'Element not found: .no-such-element').code).toBe('LOCATOR_NOT_FOUND')
    // A message that mentions a selector but no runtime must not be reclassified.
    expect(classifyEgoFailure('ego_click', 'locator("#a") not found').code).toBe('LOCATOR_NOT_FOUND')
  })

  it('maps a locator timeout to reobserve with actionSent for an action tool', () => {
    const failure = classifyEgoFailure('ego_click', 'Timeout 3000ms exceeded waiting for locator')
    expect(failure.code).toBe('TIMEOUT')
    expect(failure.retry).toBe('reobserve')
    expect(failure.actionSent).toBe(true)
    expect(failure.hint).toContain('不要原样重试')
  })

  it('keeps actionSent false for read-only tools', () => {
    const failure = classifyEgoFailure('ego_snapshot', 'Timed out reading the page')
    expect(failure.code).toBe('TIMEOUT')
    expect(failure.actionSent).toBe(false)
  })

  it('classifies missing elements as LOCATOR_NOT_FOUND', () => {
    const failure = classifyEgoFailure('ego_fill', 'element not found for selector "#q"')
    expect(failure.code).toBe('LOCATOR_NOT_FOUND')
    expect(failure.retry).toBe('reobserve')
  })

  it('classifies a dialog block and points at ego_dialog', () => {
    const failure = classifyEgoFailure('ego_click', 'blocked by a dialog')
    expect(failure.code).toBe('DIALOG_BLOCKING')
    expect(failure.hint).toContain('ego_dialog')
  })

  it('treats invalid arguments as never-retry and not sent', () => {
    const failure = classifyEgoFailure('ego_click', 'ego_click: provide either `selector` or `x`/`y`')
    expect(failure.code).toBe('INVALID_ARGS')
    expect(failure.retry).toBe('never')
    expect(failure.actionSent).toBe(false)
  })

  it('classifies a snippet syntax error as SCRIPT_ERROR, not UNKNOWN', () => {
    const failure = classifyEgoFailure(
      'ego_js',
      'Error: JavaScript evaluation failed at line 0, column 5: SyntaxError: Unexpected identifier',
    )
    expect(failure.code).toBe('SCRIPT_ERROR')
    expect(failure.retry).toBe('never')
    expect(failure.actionSent).toBe(false)
    expect(failure.hint).toContain('先改正代码')
  })

  it('classifies a snippet runtime throw as SCRIPT_ERROR as well', () => {
    const failure = classifyEgoFailure('ego_js', 'TypeError: document.bogus is not a function')
    expect(failure.code).toBe('SCRIPT_ERROR')
    expect(failure.actionSent).toBe(false)
  })

  it('does not let SCRIPT_ERROR swallow a locator failure', () => {
    const failure = classifyEgoFailure('ego_click', 'Element not found: .no-such-element-12345')
    expect(failure.code).toBe('LOCATOR_NOT_FOUND')
    expect(failure.actionSent).toBe(true)
  })

  it('falls back to UNKNOWN with an observe-first hint', () => {
    const failure = classifyEgoFailure('ego_drag', 'something unexpected happened')
    expect(failure.code).toBe('UNKNOWN')
    expect(failure.retry).toBe('reobserve')
  })

  it('failureValue is a canonical ok:false value, not a thrown error', () => {
    const value = failureValue('ego_navigate', 'net::ERR_NAME_NOT_RESOLVED')
    expect(value.ok).toBe(false)
    expect(value.code).toBe('NAVIGATION_FAILED')
    expect(value.error).toContain('ERR_NAME_NOT_RESOLVED')
  })
})
