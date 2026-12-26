/**
 * src/errors.ts — structured failure contract for ego_* tools.
 *
 * ZCode's browser-use / computer-use return `code` + `actionSent` + `retry` on
 * failure so the model can decide between "observe again" and "retry". We keep
 * the same shape natively: a *domain* failure becomes a canonical tool value
 * instead of a thrown Error (DSH tools.md: infrastructure failures throw;
 * successful domain results, even unhappy ones, are values interpreted by the
 * renderer). The renderer turns that value into a short actionable message.
 *
 * `actionSent` answers "may the page-changing action already have reached the
 * page?". A retry of a non-idempotent action (click, fill, key) is only safe
 * when it is false; otherwise observe first.
 */

import { pickText } from './language.ts'

export type EgoFailureCode =
  | 'TIMEOUT'
  | 'LOCATOR_NOT_FOUND'
  | 'NAVIGATION_FAILED'
  | 'DIALOG_BLOCKING'
  | 'CAPTCHA'
  | 'USER_CONTROLLING'
  | 'SPACE_STALE'
  | 'STALE_REF'
  | 'NOT_CLICKABLE'
  | 'TAB_CLOSED'
  | 'BROWSER_DOWN'
  | 'NO_PAYLOAD'
  | 'INVALID_ARGS'
  | 'SCRIPT_ERROR'
  | 'UNKNOWN'

export type EgoRetry = 'reobserve' | 'retry' | 'never'

export interface EgoFailure {
  code: EgoFailureCode
  actionSent: boolean
  retry: EgoRetry
  hint: string
}

/** Tools whose failure may mean the page action already reached the page. */
const ACTION_TOOLS = new Set([
  'ego_navigate',
  'ego_click',
  'ego_fill',
  'ego_key',
  'ego_select',
  'ego_check',
  'ego_drag',
  'ego_scroll',
  'ego_upload',
  'ego_dialog',
  'ego_download',
  'ego_js',
  'ego_cdp',
  'ego_http',
])

/** Codes that fail before anything reaches the page. */
const PRE_ACTION_CODES = new Set<EgoFailureCode>([
  'INVALID_ARGS',
  'SCRIPT_ERROR',
  'BROWSER_DOWN',
  'SPACE_STALE',
  'STALE_REF',
  'NOT_CLICKABLE',
  'TAB_CLOSED',
  'USER_CONTROLLING',
])

const HINTS_EN: Record<EgoFailureCode, string> = {
  TIMEOUT:
    'The action timed out. Look at the current state with ego_page_info or ego_snapshot first; do not repeat the same action unchanged.',
  LOCATOR_NOT_FOUND:
    'Target not found. Take a new ego_snapshot for a current ref or locate it another way; do not retry the old selector or ref. If it only appears later, wait with ego_wait_for_selector.',
  NAVIGATION_FAILED:
    'Navigation failed. Check the URL and the network; confirm the current page with ego_page_info before the next step.',
  DIALOG_BLOCKING:
    'The page has an open dialog. Accept or dismiss it with ego_dialog, then go on.',
  CAPTCHA:
    'The page shows a human verification. Let the user complete it in the ego browser or wait with ego_wait_for_human; do not try to get around it.',
  USER_CONTROLLING:
    'The user has taken over the browser. Stop and ask the user; do not take over or retry.',
  SPACE_STALE:
    'The task space is gone. The plugin falls back to the space name and retries; if it still fails, open it again with ego_space_open.',
  STALE_REF:
    'The ref is no longer valid: its node was rebuilt or replaced, or the document navigated. If the error names a new ref, use that one; otherwise take a new ego_snapshot first. Never reuse the old ref.',
  NOT_CLICKABLE:
    'Nothing was clicked. Covered: close or accept the element the message names (or click that one), then try again. Disabled: fill in or choose what it waits for. Not visible: open the menu or section it belongs to. Pass force:true only when the click should land on whatever is on top.',
  TAB_CLOSED:
    'Open the address again with ego_navigate and go on from there. Nothing that was typed or playing was lost: such tabs are kept.',
  BROWSER_DOWN:
    'The browser is not available. Run ego_doctor, wait for the cold start or restart it, then try again. With an external runtime (a bridge to the official ego lite), first check that the CLI path is right and ego lite is running.',
  NO_PAYLOAD:
    'The script returned no result. Confirm the page state with ego_page_info, then retry.',
  INVALID_ARGS:
    'Invalid arguments. Correct them as the message says; do not send them unchanged.',
  SCRIPT_ERROR:
    'The script failed. Check the expression or selector syntax (SyntaxError / ReferenceError / TypeError); the same expression will fail again, so correct it first.',
  UNKNOWN:
    'Observe before you decide: look at the current state with ego_page_info or ego_snapshot, do not repeat the same action.',
}

const HINTS: Record<EgoFailureCode, string> = {
  // No Chinese text yet for the codes added with the English hints.
  NOT_CLICKABLE: HINTS_EN.NOT_CLICKABLE,
  TAB_CLOSED: HINTS_EN.TAB_CLOSED,
  TIMEOUT:
    '动作用时超时：先 ego_page_info / ego_snapshot 看当前状态，不要原样重试同一动作。',
  LOCATOR_NOT_FOUND:
    '目标没找到：重新 ego_snapshot 取最新 ref 或换定位方式，不要重试旧 selector/ref。',
  NAVIGATION_FAILED:
    '导航失败：核对 URL 与网络；先 ego_page_info 确认当前页，再决定下一步。',
  DIALOG_BLOCKING:
    '页面有未处理的对话框：先用 ego_dialog 接受/取消，再继续操作。',
  CAPTCHA:
    '页面出现人机验证：让用户在 ego 浏览器里完成，或用 ego_wait_for_human 等待；不要尝试绕过。',
  USER_CONTROLLING:
    '用户已接管浏览器：停下来询问用户，不要 takeOver 或重试。',
  SPACE_STALE:
    '任务空间已失效：插件会重置到空间名重试；仍失败就用 ego_space_open 重新打开。',
  STALE_REF:
    'ref 已失效（节点被重建/替换或文档已导航）：错误里给出新 ref 时直接改用新 ref；否则先 ego_snapshot 再操作，不要复用旧 ref。',
  BROWSER_DOWN:
    '浏览器不可用：跑 ego_doctor 体检；等待冷启动或重启后再试。外部运行时（如接官方 ego lite 的桥）先确认 CLI 路径正确且 ego lite 正在运行。',
  NO_PAYLOAD:
    '脚本没有产生结果：先用 ego_page_info 确认页面状态，再重试。',
  INVALID_ARGS:
    '参数不合法：按提示修正后重试，不要原样发送。',
  SCRIPT_ERROR:
    '脚本执行失败：核对表达式/选择器语法（SyntaxError / ReferenceError / TypeError）；同一表达式重试必然再错，先改正代码再调用。',
  UNKNOWN:
    '先观察再决定：用 ego_page_info / ego_snapshot 看当前状态，不要重复同一动作。',
}

const RETRY: Record<EgoFailureCode, EgoRetry> = {
  TIMEOUT: 'reobserve',
  LOCATOR_NOT_FOUND: 'reobserve',
  NAVIGATION_FAILED: 'reobserve',
  DIALOG_BLOCKING: 'reobserve',
  CAPTCHA: 'never',
  USER_CONTROLLING: 'never',
  SPACE_STALE: 'retry',
  STALE_REF: 'reobserve',
  NOT_CLICKABLE: 'reobserve',
  TAB_CLOSED: 'reobserve',
  BROWSER_DOWN: 'retry',
  NO_PAYLOAD: 'retry',
  INVALID_ARGS: 'never',
  SCRIPT_ERROR: 'never',
  UNKNOWN: 'reobserve',
}

/**
 * Classify a failure message into the stable contract.
 *
 * Order matters: user-control / stale-space / browser-down are checked before
 * the generic timeout/not-found patterns, because their messages often contain
 * those words too and misclassifying them would invite an unsafe retry.
 */
export function classifyEgoFailure(tool: string, error: string): EgoFailure {
  const message = error.trim()
  let code: EgoFailureCode = 'UNKNOWN'
  // Our own markers come first: they quote page text, which may contain any of the words below.
  if (/(^|\s)NOT_CLICKABLE: /.test(message)) {
    code = 'NOT_CLICKABLE'
  } else if (/^TAB_CLOSED: /.test(message)) {
    code = 'TAB_CLOSED'
  } else if (/user is controlling|user-owned|not assigned to an agent|ownership/i.test(message)) {
    code = 'USER_CONTROLLING'
  } else if (/stale snapshot|STALE_REF/i.test(message)) {
    code = 'STALE_REF'
  } else if (/task space not found/i.test(message)) {
    code = 'SPACE_STALE'
  } else if (
    /cdp channel is not open|could not connect|econnrefused|browser (was |is )?not (reachable|running|ready)|failed to spawn|cli could not be started|enoent/i.test(
      message,
    )
  ) {
    code = 'BROWSER_DOWN'
  } else if (/^(ego_[a-z_]+:\s*)?(provide|url is required|missing|requires|invalid|expected )/i.test(message)) {
    // Our own pre-action validation. Checked before the locator patterns
    // because such a message often names a selector/x-y pair and would
    // otherwise be misread as a missing element.
    code = 'INVALID_ARGS'
  } else if (/javascript evaluation failed|syntax\s?error|referenceerror|typeerror|rangeerror|unexpected (?:identifier|token)|is not defined|is not a function/i.test(message)) {
    // Script errors from ego_js / ego_cdp: a syntax error or a throw inside the
    // evaluated snippet. Kept ahead of the locator patterns so "… is not defined"
    // is not read as a missing element, and listed in PRE_ACTION_CODES because
    // nothing reached the page.
    code = 'SCRIPT_ERROR'
  } else if (/captcha|human verification|turnstile|recaptcha|hcaptcha/i.test(message)) {
    code = 'CAPTCHA'
  } else if (
    // #132: an external runtime (a user bridge to the official ego lite CLI)
    // fails at startup when the CLI is missing or the app is closed. Those
    // messages say "not found" / "not running", so without this branch they are
    // read as a missing element and the hint sends the model hunting for a
    // selector that was never the problem.
    /ego[ -]?lite|ego-browser\.exe/i.test(message) &&
    /not found|not running|not set|not reachable|unreachable|no such file|ENOENT/i.test(message)
  ) {
    code = 'BROWSER_DOWN'
  } else if (/native dialog|javascript dialog|dialog (is|was) (open|blocking)|blocked by a dialog/i.test(message)) {
    code = 'DIALOG_BLOCKING'
  } else if (/timed? ?out|timeout|deadline exceeded/i.test(message)) {
    code = 'TIMEOUT'
  } else if (
    /not found|no element|unable to find|strict mode violation|selector|locator|element (is )?not|no node/i.test(
      message,
    )
  ) {
    code = 'LOCATOR_NOT_FOUND'
  } else if (/net::err|navigation|frame was detached|goto /i.test(message)) {
    code = 'NAVIGATION_FAILED'
  } else if (/no .*json payload|no @@ego|finished but no/i.test(message)) {
    code = 'NO_PAYLOAD'
  }
  const actionSent = ACTION_TOOLS.has(tool) && !PRE_ACTION_CODES.has(code)
  return { code, actionSent, retry: RETRY[code], hint: pickText({ zh: HINTS, en: HINTS_EN })[code] }
}

/** The canonical failure value a tool returns (never thrown by design). */
export function failureValue(tool: string, error: string): EgoFailure & { ok: false; error: string } {
  return { ok: false, error, ...classifyEgoFailure(tool, error) }
}
