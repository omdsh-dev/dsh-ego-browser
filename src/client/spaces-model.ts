/**
 * Pure model behind the Agent Browser panel's card overview.
 *
 * The worker streams a flat list of pages. Each page may carry the task space
 * (the agent's own window and tab group) it lives in — see
 * `src/task-spaces-file.ts`. This module folds that list into spaces, narrows
 * it to the conversation the panel belongs to, and holds the small rules for
 * fitting a page to the panel. It has no DOM, React or network access, so the
 * rules can be unit-tested without a browser; `index.ts` bundles it into the
 * single `lib/client.js` the DSH loader injects.
 */

export type SpaceOwnership = 'agent' | 'agentDelegatedToUser' | 'user'

/** The viewport the panel has the page emulated at (CSS px), when it is fitted to the panel. */
export interface PageFit {
  readonly width: number
  readonly height: number
  readonly deviceScaleFactor?: number
}

export interface PageInfo {
  readonly targetId: string
  readonly url?: string
  readonly title?: string
  readonly active?: boolean
  readonly lastActive?: number
  readonly humanCheck?: { readonly detected?: boolean } | null
  readonly space?: { readonly id: string; readonly name: string; readonly ownership?: SpaceOwnership }
  /** Present only while the page's viewport is emulated; see `POST /api/ego/viewport`. */
  readonly fit?: PageFit | null
}

export interface SpaceGroup<P extends PageInfo = PageInfo> {
  /** The runtime's task-space id; `~default` / `~other` for the pseudo groups below. */
  readonly id: string
  readonly name: string
  /** `null` when the worker did not say who owns it (older worker, or a loose page). */
  readonly ownership: SpaceOwnership | null
  /**
   * `space`   — a real task space.
   * `default` — the worker sent no task-space data at all: everything is one group.
   * `other`   — pages that belong to no task space while others do.
   */
  readonly kind: 'space' | 'default' | 'other'
  /** In worker order (the page the agent is on first). */
  readonly pages: readonly P[]
  /** The page the card previews and a click opens. */
  readonly lead: P
  readonly lastActive: number
  /** Frames arrived for one of its pages within the live window. */
  readonly live: boolean
  readonly captcha: boolean
}

const BLANK = /^(about:blank)?$/

function isBlank(page: PageInfo): boolean {
  return BLANK.test(page.url ?? '')
}

/**
 * The page a space is "on". The agent's own page wins; otherwise the page that
 * streamed most recently; otherwise (nothing streamed yet) the newest real page,
 * because the worker lists pages in creation order and a space's first page is
 * usually its blank anchor.
 */
export function leadPage<P extends PageInfo>(pages: readonly P[]): P {
  const active = pages.find((page) => page.active === true)
  if (active) return active
  let freshest: P | undefined
  for (const page of pages) {
    if ((page.lastActive ?? 0) > (freshest?.lastActive ?? 0)) freshest = page
  }
  if (freshest) return freshest
  for (let i = pages.length - 1; i >= 0; i--) {
    if (!isBlank(pages[i]!)) return pages[i]!
  }
  return pages[pages.length - 1]!
}

interface Bucket<P extends PageInfo> {
  id: string
  name: string
  ownership: SpaceOwnership | null
  kind: SpaceGroup['kind']
  pages: P[]
}

const DEFAULT_ID = '~default'
const OTHER_ID = '~other'

/** Stable card order: creation order (numeric id), then named spaces, then loose pages. */
function compareGroups(a: SpaceGroup, b: SpaceGroup): number {
  const rank = (group: SpaceGroup): number => (group.kind === 'other' ? 2 : /^\d+$/.test(group.id) ? 0 : 1)
  if (rank(a) !== rank(b)) return rank(a) - rank(b)
  if (rank(a) === 0) return Number(a.id) - Number(b.id)
  return a.name.localeCompare(b.name)
}

export function groupPages<P extends PageInfo>(pages: readonly P[], now: number, liveWindowMs: number): SpaceGroup<P>[] {
  if (pages.length === 0) return []
  const anyTagged = pages.some((page) => page.space !== undefined)
  const buckets = new Map<string, Bucket<P>>()
  for (const page of pages) {
    const tag = page.space
    const key = tag ? tag.id : anyTagged ? OTHER_ID : DEFAULT_ID
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = tag
        ? { id: tag.id, name: tag.name, ownership: tag.ownership ?? null, kind: 'space', pages: [] }
        : { id: key, name: '', ownership: null, kind: anyTagged ? 'other' : 'default', pages: [] }
      buckets.set(key, bucket)
    }
    bucket.pages.push(page)
  }
  const groups: SpaceGroup<P>[] = []
  for (const bucket of buckets.values()) {
    const lastActive = bucket.pages.reduce((latest, page) => Math.max(latest, page.lastActive ?? 0), 0)
    groups.push({
      id: bucket.id,
      name: bucket.name,
      ownership: bucket.ownership,
      kind: bucket.kind,
      pages: bucket.pages,
      lead: leadPage(bucket.pages),
      lastActive,
      live: lastActive > 0 && now - lastActive <= liveWindowMs,
      captcha: bucket.pages.some((page) => page.humanCheck?.detected === true),
    })
  }
  return groups.sort(compareGroups)
}

export interface LabelStrings {
  readonly defaultName: string
  readonly otherName: string
  readonly session: (id: string) => string
}

/**
 * Friendly card title. DSH names a space `dsh-agent` (shared) or
 * `dsh-agent-<session>` (one per conversation); anything else (a space the
 * agent or user named) is shown as written.
 */
export function spaceLabel(group: Pick<SpaceGroup, 'kind' | 'name'>, strings: LabelStrings): string {
  if (group.kind === 'default') return strings.defaultName
  if (group.kind === 'other') return strings.otherName
  if (group.name === 'dsh-agent') return strings.defaultName
  const session = /^dsh-agent-([A-Za-z0-9_-]{1,16})$/.exec(group.name)
  if (session) return strings.session(session[1]!)
  return group.name || strings.defaultName
}

/** A page that has not been given an address yet: nothing to show, so no picture to wait for. */
export function isBlankPage(url: string | undefined): url is undefined | '' | 'about:blank' {
  return url === undefined || url === '' || url === 'about:blank'
}

/** `example.com/docs` for a web page; empty for a blank one. */
export function pageSubtitle(url: string | undefined): string {
  if (isBlankPage(url)) return ''
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return url
    const path = parsed.pathname === '/' ? '' : parsed.pathname
    return parsed.host.replace(/^www\./, '') + path + parsed.search
  } catch {
    return url
  }
}

/** A card's still is out of date when its page navigated or retitled. */
export function thumbKey(page: Pick<PageInfo, 'url' | 'title'>): string {
  return `${page.url ?? ''}\u0000${page.title ?? ''}`
}

/**
 * How many stills the panel keeps before dropping the oldest. The budget
 * grows with the live page count: evicting the still of a page that is
 * still live would make the panel request it again immediately, which
 * evicts another — an endless evict→refetch loop (M3). The host caps the
 * list it serves, so the budget stays bounded.
 */
export function stillBudget(pageCount: number, minimum: number): number {
  return Math.max(minimum, Math.max(0, pageCount))
}

/** What the panel knows about one page's card still. */
export interface StillFetchState {
  /** Navigation key of the last successful fetch; kept after the LRU budget evicted the bitmap. */
  readonly fetchedKey?: string
  /** Navigation key currently queued or in flight. */
  readonly pendingKey?: string
  /** Last failure, with the key it failed for. */
  readonly failed?: { readonly key: string; readonly at: number }
}

/**
 * Whether a card's still must be (re)requested for a navigation key. A page
 * whose still was already fetched for this key is skipped even when the LRU
 * budget evicted its bitmap: eviction frees memory only, not the knowledge
 * that the page was captured — re-requesting it would evict another and
 * start the evict→refetch loop again (M3).
 */
export function stillNeedsFetch(state: StillFetchState, pageKey: string, now: number, retryMs: number): boolean {
  if (state.fetchedKey === pageKey) return false
  if (state.pendingKey === pageKey) return false
  if (state.failed && state.failed.key === pageKey && now - state.failed.at < retryMs) return false
  return true
}

/**
 * Where the panel lands the first time it knows how many pages the conversation
 * has: the live view for one, the card overview for several. Decided once — a
 * page opening later must not yank the user out of the one they are watching.
 */
export function initialView(pageCount: number): 'grid' | 'focus' {
  return pageCount > 1 ? 'grid' : 'focus'
}

/**
 * The suffix the host appends to the shared space name to give a conversation
 * its own space (`dsh-agent-<suffix>`). It mirrors `spaceNameForSession` in
 * `src/index.ts` — the host half cannot be imported into the browser bundle, so
 * `tests/spaces-model.test.ts` pins the two together.
 */
export function sessionSpaceSuffix(sessionId: string | null | undefined): string {
  if (!sessionId) return ''
  return String(sessionId).replace(/^session-/, '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8)
}

export interface SpaceScope<P extends PageInfo = PageInfo> {
  /** The conversation's own space; `null` while it has opened no page yet. */
  readonly mine: SpaceGroup<P> | null
  /** Other registered spaces, including sub-agents. */
  readonly others: readonly SpaceGroup<P>[]
  /**
   * False when nothing could be attributed (no session id, or an older worker):
   * every page is then the panel's own and there is nothing to fold away.
   */
  readonly scoped: boolean
}

/**
 * Split the spaces into this conversation's and the rest.
 *
 * Isolation lives in the agent's tool calls (every session drives its own
 * `dsh-agent-<id>` space), but the worker lists every page of the browser. The
 * panel therefore narrows itself: it shows its conversation's space and keeps
 * the others one tap away.
 */
export function scopeGroups<P extends PageInfo>(
  groups: readonly SpaceGroup<P>[],
  sessionId: string | null | undefined,
  defaultSpace: string | number = 'dsh-agent',
  sessionScoped?: boolean,
): SpaceScope<P> {
  const suffix = sessionSpaceSuffix(sessionId)
  const only = groups.length === 1 ? groups[0]! : null
  // An older worker sends no task-space data: one default group, nothing to tell apart.
  if (only && only.kind === 'default') return { mine: only, others: [], scoped: false }
  if (suffix === '') return { mine: null, others: [], scoped: false }
  const prefix = `${defaultSpace}-`
  const tagged = groups.filter((group) => group.kind === 'space')
  const own = tagged.find((group) => group.name === `${prefix}${suffix}`)
  const shared = tagged.find((group) => typeof defaultSpace === 'number' ? group.id === String(defaultSpace) : group.name === defaultSpace)
  // Older hosts omit the flag. Only use the shared space when no session spaces are present.
  const useShared = sessionScoped === false || (sessionScoped === undefined && !tagged.some((group) => group.name.startsWith(prefix)))
  const mine = (useShared ? shared : own) ?? null
  return { mine, others: tagged.filter((group) => group !== mine), scoped: true }
}

/** The pages the panel treats as "its own": the scope's space, or every page when nothing can be attributed. */
export function scopePages<P extends PageInfo>(scope: SpaceScope<P>, allPages: readonly P[]): readonly P[] {
  if (!scope.scoped) return scope.mine ? scope.mine.pages : allPages
  return scope.mine ? scope.mine.pages : []
}

/** The agent touched the page within the live window. */
export function isPageLive(page: Pick<PageInfo, 'lastActive'>, now: number, liveWindowMs: number): boolean {
  const at = page.lastActive ?? 0
  return at > 0 && now - at <= liveWindowMs
}

/** The emulated viewport a page reports, or `null` when it has none (or garbage). */
export function pageFit(page: Pick<PageInfo, 'fit'>): PageFit | null {
  const fit = page.fit
  if (!fit) return null
  const width = Number(fit.width)
  const height = Number(fit.height)
  if (!(width > 0) || !(height > 0)) return null
  const scale = Number(fit.deviceScaleFactor)
  return scale > 0
    ? { width: Math.round(width), height: Math.round(height), deviceScaleFactor: scale }
    : { width: Math.round(width), height: Math.round(height) }
}

/** The smallest viewport the host will emulate (`clampEmulatedViewport` in `src/worker/window-size.ts`). */
export const MIN_FIT_WIDTH = 240
export const MIN_FIT_HEIGHT = 160

export interface FitSize {
  readonly width: number
  readonly height: number
}

/**
 * The viewport to emulate for a stage of this CSS size, or `null` while the
 * stage is hidden or too small to be a browser (a collapsed sidebar measures 0).
 */
export function fitTarget(stageWidth: number, stageHeight: number): FitSize | null {
  if (!Number.isFinite(stageWidth) || !Number.isFinite(stageHeight)) return null
  const width = Math.round(stageWidth)
  const height = Math.round(stageHeight)
  if (width < MIN_FIT_WIDTH || height < MIN_FIT_HEIGHT) return null
  return { width, height }
}

/**
 * Whether a page's current emulation already matches the stage. Sub-pixel
 * jitter while the sidebar is dragged must not re-lay-out the page every frame.
 */
export function fitIsCurrent(fit: FitSize | null, target: FitSize, tolerance = 2): boolean {
  return fit !== null && Math.abs(fit.width - target.width) <= tolerance && Math.abs(fit.height - target.height) <= tolerance
}

/**
 * A fit lives only while its page is watched live in the panel: the panel hands
 * the page back its own size when you leave it (another page, the overview, the
 * panel closing). Without this a page would stay laid out at a stale sidebar
 * width — and the agent would keep working in it — long after the panel is gone.
 *
 * @param watching - the page shown live right now, `null` in the overview.
 * @param own - pages this panel has laid out at its own size.
 * @returns the pages to give their own size back.
 */
export function fitsToRelease(watching: string | null, own: Iterable<string>): string[] {
  return [...own].filter((id) => id !== watching)
}
