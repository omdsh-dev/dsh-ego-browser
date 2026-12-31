/**
 * src/snapshot-diff.ts — content-level diff for `ego_snapshot({ diff: true })`.
 *
 * Why a content diff (not a ref diff): the semantic tree is rebuilt from
 * `DOMSnapshot.captureSnapshot` on every call, and `ref=` is the stable
 * `backendNodeId`. Nodes that persist keep their ref; nodes that went away
 * disappear. So comparing the rendered lines by a ref-anchored identity is
 * enough to answer "what changed", without claiming that a line's ref is still
 * clickable — the tool tells the caller to take a fresh snapshot before acting.
 *
 * Mutable marks (`value=`, `checked`, `disabled`) are excluded from the
 * identity but still surface as `changed` pairs, so a toggled checkbox or a
 * filled input reads as a change instead of a removed+added node.
 */

import { pickText } from './language.ts'

export interface SnapshotLine {
  indent: string
  /** Role + accessible name, without the `[...]` marks. */
  base: string
  /** The `ref=` mark, used as the identity anchor. */
  ref: string
  /** Normalized identity: indent + base + ref. */
  identity: string
  raw: string
}

export interface SnapshotDiff {
  changed: boolean
  addedCount: number
  removedCount: number
  changedCount: number
  added: string[]
  removed: string[]
  changedLines: { before: string; after: string }[]
  summary: string
}

const MAX_SAMPLES = 15

/**
 * Split one rendered snapshot line into identity + raw text.
 *
 * Snapshot lines look like:
 *   `  button "Save" [ref=812, loc=testid:save, action=click, value=x]`
 * A line without marks is its own identity.
 */
export function parseSnapshotLine(raw: string): SnapshotLine {
  const indentMatch = /^(\s*)/.exec(raw)
  const indent = indentMatch?.[1] ?? ''
  const body = raw.slice(indent.length)
  const marksMatch = /^(.*?)\s*\[([^\]]*)\]$/.exec(body)
  const base = marksMatch ? marksMatch[1]! : body
  const marks = marksMatch
    ? marksMatch[2]!
        .split(',')
        .map((mark) => mark.trim())
        .filter((mark) => mark !== '')
    : []
  const ref = marks.find((mark) => mark.startsWith('ref=')) ?? ''
  return { indent, base, ref, identity: `${indent}${base}${ref === '' ? '' : ` ${ref}`}`, raw }
}

/** Parse a whole snapshot text into lines (blank lines dropped). */
export function parseSnapshotText(text: string): SnapshotLine[] {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map(parseSnapshotLine)
}

function groupByIdentity(lines: SnapshotLine[]): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const line of lines) {
    const bucket = map.get(line.identity)
    if (bucket === undefined) map.set(line.identity, [line.raw])
    else bucket.push(line.raw)
  }
  return map
}

function under(bucket: string[] | undefined, index: number): string | undefined {
  return bucket !== undefined && index < bucket.length ? bucket[index] : undefined
}

/** Compare two full snapshot texts. Pure, deterministic, no I/O. */
export function diffSnapshots(previous: string, next: string): SnapshotDiff {
  const before = parseSnapshotText(previous)
  const after = parseSnapshotText(next)
  const beforeByIdentity = groupByIdentity(before)
  const afterByIdentity = groupByIdentity(after)

  const added: string[] = []
  const removed: string[] = []
  const changedLines: { before: string; after: string }[] = []
  const identities = new Set([...beforeByIdentity.keys(), ...afterByIdentity.keys()])

  for (const identity of identities) {
    const beforeRaws = beforeByIdentity.get(identity) ?? []
    const afterRaws = afterByIdentity.get(identity) ?? []
    if (beforeRaws.length === 0) {
      added.push(...afterRaws)
      continue
    }
    if (afterRaws.length === 0) {
      removed.push(...beforeRaws)
      continue
    }
    const shared = Math.min(beforeRaws.length, afterRaws.length)
    for (let i = 0; i < shared; i += 1) {
      const left = under(beforeRaws, i)
      const right = under(afterRaws, i)
      if (left !== undefined && right !== undefined && left !== right) {
        changedLines.push({ before: left, after: right })
      }
    }
    for (let i = shared; i < afterRaws.length; i += 1) added.push(afterRaws[i]!)
    for (let i = shared; i < beforeRaws.length; i += 1) removed.push(beforeRaws[i]!)
  }

  const changed = added.length > 0 || removed.length > 0 || changedLines.length > 0
  const summary = changed
    ? pickText({
        zh: `页面有变化：新增 ${added.length} 行，移除 ${removed.length} 行，变化 ${changedLines.length} 处`,
        en: `the page changed: ${added.length} lines added, ${removed.length} removed, ${changedLines.length} changed`,
      })
    : pickText({ zh: '页面无变化', en: 'no change on the page' })
  return {
    changed,
    addedCount: added.length,
    removedCount: removed.length,
    changedCount: changedLines.length,
    added: added.slice(0, MAX_SAMPLES),
    removed: removed.slice(0, MAX_SAMPLES),
    changedLines: changedLines.slice(0, MAX_SAMPLES),
    summary,
  }
}

export interface SnapshotObserveResult {
  /** Full text on a non-diff call or the first (baseline) diff call. */
  text?: string
  ok: true
  /** Generation the refs in this result belong to (also set on diffs). */
  snapshotId?: string
  baseline?: boolean
  tries?: number
  changed?: boolean
  addedCount?: number
  removedCount?: number
  changedCount?: number
  added?: string[]
  removed?: string[]
  changedLines?: { before: string; after: string }[]
  summary?: string
  note?: string
}

/**
 * One ref from a snapshot's `refs` array (the runtime's structured half of the
 * snapshot). `ref` is the stringified CDP backendNodeId — the same number that
 * appears as `ref=N` in the semantic tree. `locator` is the runtime's stable
 * `loc=` value (absent on older runtimes).
 */
export interface SnapshotRefMeta {
  ref: string
  role: string
  name: string
  locator?: string
}

/** Normalize the untrusted `refs` payload emitted by the snapshot script. */
export function normalizeSnapshotRefs(input: unknown): SnapshotRefMeta[] {
  if (!Array.isArray(input)) return []
  const out: SnapshotRefMeta[] = []
  const seen = new Set<string>()
  for (const item of input) {
    if (item === null || typeof item !== 'object') continue
    const raw = item as Record<string, unknown>
    const id =
      typeof raw.backendNodeId === 'number' || typeof raw.backendNodeId === 'string'
        ? String(raw.backendNodeId)
        : ''
    if (!/^\d+$/.test(id) || seen.has(id)) continue
    seen.add(id)
    out.push({
      ref: id,
      role: typeof raw.role === 'string' ? raw.role : '',
      name: typeof raw.name === 'string' ? raw.name : '',
      ...(typeof raw.locator === 'string' && raw.locator !== '' ? { locator: raw.locator } : {}),
    })
  }
  return out
}

/** Refs of one earlier full snapshot; enough to recognise its elements later. */
interface SnapshotGeneration {
  id: string
  refs: SnapshotRefMeta[]
}

interface SnapshotEntry {
  text: string
  id: string
  refs: SnapshotRefMeta[]
  /** Earlier full snapshots of this key, oldest first (metadata only). */
  history: SnapshotGeneration[]
}

export interface StaleRefVerdict {
  ok: boolean
  message: string
}

/**
 * A bounded per-key cache of snapshot text plus the ref metadata of recent
 * generations.
 *
 * `refs` are CDP backendNodeIds and stay valid for as long as the DOM node
 * lives, even across newer snapshots of the same document. The plugin used to
 * reject every action that carried an older snapshotId ("stale snapshot
 * s1 -> s2"), which forced a full re-location after almost every observation.
 * Now earlier generations are remembered by their ref metadata: an older
 * snapshotId is accepted while its target ref is still present in the current
 * generation; otherwise the error names the element's new ref when it can be
 * identified unambiguously.
 */
export class SnapshotCache {
  private readonly entries = new Map<string, SnapshotEntry>()
  private seq = 0
  constructor(
    private readonly maxEntries = 32,
    /** How many superseded generations per key stay eligible for this check. */
    private readonly maxGenerations = 24,
  ) {}

  private nextId(): string {
    this.seq = (this.seq + 1) >>> 0
    return `s${this.seq.toString(16).padStart(8, '0').slice(-8)}`
  }

  get(key: string): string | undefined {
    return this.entries.get(key)?.text
  }

  /** Current ref generation for a key; undefined when no snapshot exists. */
  currentId(key: string): string | undefined {
    return this.entries.get(key)?.id
  }

  /** Ref metadata of the current generation (empty when none/unknown runtime). */
  currentRefs(key: string): SnapshotRefMeta[] {
    return this.entries.get(key)?.refs ?? []
  }

  private store(key: string, entry: SnapshotEntry): void {
    // Map order doubles as LRU order: re-inserting moves the key to the end.
    this.entries.delete(key)
    this.entries.set(key, entry)
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next()
      if (oldest.done === true) break
      this.entries.delete(oldest.value)
    }
  }

  clear(): void {
    this.entries.clear()
  }

  /**
   * Record one successful snapshot and optionally return a diff.
   *
   * The first diff call has no baseline, so it returns the full tree with
   * `baseline: true` (mirroring ZCode's "first observation is always complete").
   */
  observe(
    key: string,
    text: string,
    opts: { diff: boolean; tries?: number; refs?: unknown },
  ): SnapshotObserveResult {
    const existing = this.entries.get(key)
    const refs = normalizeSnapshotRefs(opts.refs)
    if (!opts.diff || existing === undefined) {
      const snapshotId = this.nextId()
      // Archive the superseded generation (metadata only) so its snapshotId
      // can still be recognised while its refs live on in the DOM.
      const history = existing
        ? [...existing.history, { id: existing.id, refs: existing.refs }].slice(-this.maxGenerations)
        : []
      this.store(key, { text, id: snapshotId, refs, history })
      if (!opts.diff) return { ok: true, text, tries: opts.tries, snapshotId }
      return {
        ok: true,
        baseline: true,
        changed: true,
        text,
        tries: opts.tries,
        snapshotId,
        summary: pickText({
          zh: '首次快照（无上一份基线），返回完整树；下一次 diff 才能比较',
          en: 'first snapshot (nothing to compare with yet), the full tree is returned; the next diff can compare',
        }),
        note: diffNote(),
      }
    }
    const diff = diffSnapshots(existing.text, text)
    // A diff describes the same ref generation as its baseline. Do not advance
    // the generation here: only a full snapshot starts a new one. A runtime
    // that does not send refs keeps the metadata it had.
    this.store(key, { ...existing, text, refs: opts.refs === undefined ? existing.refs : refs })
    return { ok: true, baseline: false, tries: opts.tries, snapshotId: existing.id, ...diff, note: diffNote() }
  }

  /**
   * Decide whether an action carrying `requestedSnapshotId` may still run
   * (#141). `targetRefs` are the refs named by the action's selector args.
   *
   * - current id → always ok
   * - an older remembered generation → ok only when every target ref is still
   *   in the current generation (same backendNodeId)
   * - when a target ref is gone, a unique current element with the same stable
   *   locator (or, failing that, the same role+name) is reported as its new
   *   ref; ambiguous or missing matches get an explicit error instead of a
   *   guess
   * - unknown/expired generation or non-ref targets → the historical stale error
   */
  checkRefGeneration(key: string, requestedSnapshotId: string, targetRefs: string[]): StaleRefVerdict {
    const entry = this.entries.get(key)
    const current = entry?.id
    const plain = `stale snapshot: expected ${requestedSnapshotId}, current ${current ?? 'none'} — call ego_snapshot again`
    if (entry === undefined || current === undefined) return { ok: false, message: plain }
    if (requestedSnapshotId === current) return { ok: true, message: '' }
    const generation = entry.history.find((g) => g.id === requestedSnapshotId)
    if (generation === undefined) return { ok: false, message: plain }
    if (targetRefs.length === 0) return { ok: false, message: plain }
    const currentRefs = entry.refs
    const pending: string[] = []
    for (const ref of targetRefs) {
      if (currentRefs.some((r) => r.ref === ref)) continue
      const old = generation.refs.find((r) => r.ref === ref)
      if (old === undefined) {
        return {
          ok: false,
          message: `stale snapshot: expected ${requestedSnapshotId}, current ${current} — ref=${ref} is not part of snapshot ${requestedSnapshotId}; call ego_snapshot again`,
        }
      }
      // Prefer the stable locator; fall back to role+name only when the
      // locator no longer matches anything (older runtimes have none).
      let candidates: SnapshotRefMeta[] =
        old.locator === undefined ? [] : currentRefs.filter((r) => r.locator === old.locator)
      if (candidates.length === 0) {
        candidates = currentRefs.filter((r) => r.role === old.role && r.name === old.name)
      }
      if (candidates.length === 1) {
        pending.push(`ref=${ref} is now ref=${candidates[0]!.ref}`)
        continue
      }
      if (candidates.length > 1) {
        return {
          ok: false,
          message: `stale snapshot: expected ${requestedSnapshotId}, current ${current} — ref=${ref} is no longer live and ${candidates.length} elements now match role=${old.role} name=${JSON.stringify(old.name)}; ambiguous, call ego_snapshot again`,
        }
      }
      pending.push(`ref=${ref} no longer exists in the current snapshot`)
    }
    if (pending.length === 0) return { ok: true, message: '' }
    return {
      ok: false,
      message: `stale snapshot: expected ${requestedSnapshotId}, current ${current} — ${pending.join('; ')}; call ego_snapshot again`,
    }
  }

  /** Legacy direct setter kept for callers that only store text. */
  set(key: string, text: string, id?: string): void {
    const existing = this.entries.get(key)
    const nextId = id ?? this.nextId()
    if (existing !== undefined && existing.id === nextId) {
      this.store(key, { ...existing, text })
      return
    }
    const history = existing
      ? [...existing.history, { id: existing.id, refs: existing.refs }].slice(-this.maxGenerations)
      : []
    this.store(key, { text, id: nextId, refs: [], history })
  }
}

function diffNote(): string {
  return pickText({
    zh: 'diff 只说明页面变化；要点击/输入，先重新 ego_snapshot 取完整树（ref/loc 才是可操作依据）。',
    en: 'A diff only shows what changed. To click or type, take a full ego_snapshot again: its ref/loc values are what you act on.',
  })
}

export interface SnapshotContinuation {
  snapshotId: string
  offset: number
}

export interface SnapshotSlice {
  text: string
  truncated: boolean
  nextOffset?: number
  error?: string
}

/** Parse the `<snapshotId>:<offset>` token returned as `continuation`. */
export function parseSnapshotContinuation(value: string): SnapshotContinuation | null {
  const match = /^(s[0-9a-f]{8}):(\d+)$/.exec(value.trim())
  if (!match) return null
  return { snapshotId: match[1]!, offset: Number(match[2]) }
}

/**
 * Crop one snapshot response: optionally to a ref subtree, then to a character
 * budget. The continuation offset always refers to the text after the optional
 * subtree crop, so callers can resume without skipping or duplicating lines.
 */
export function sliceSnapshotText(
  text: string,
  opts: { subtreeRef?: number; maxChars?: number; offset?: number } = {},
): SnapshotSlice {
  let base = text
  if (opts.subtreeRef !== undefined) {
    const wanted = opts.subtreeRef
    const lines = base.split('\n')
    const index = lines.findIndex((line) => new RegExp(`\\[ref=${wanted}(?:,|\\])`).test(line))
    if (index < 0) return { text: '', truncated: false, error: `subtree ref=${wanted} not found` }
    const baseIndent = (lines[index]!.match(/^\s*/) ?? [''])[0].length
    let end = index + 1
    while (end < lines.length) {
      const line = lines[end]!
      if (line.trim() === '') {
        end++
        continue
      }
      const indent = (line.match(/^\s*/) ?? [''])[0].length
      if (indent <= baseIndent) break
      end++
    }
    base = lines.slice(index, end).join('\n')
  }
  const maxChars = opts.maxChars === undefined ? 24_000 : Math.max(1, Math.floor(opts.maxChars))
  const offset = opts.offset === undefined ? 0 : Math.max(0, Math.floor(opts.offset))
  if (offset > base.length) return { text: '', truncated: false, error: 'continuation is past the end of the snapshot' }
  const end = Math.min(base.length, offset + maxChars)
  return {
    text: base.slice(offset, end),
    truncated: end < base.length,
    ...(end < base.length ? { nextOffset: end } : {}),
  }
}
