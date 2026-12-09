/**
 * Read-only view of the ego-lite runtime's `task-spaces.json`.
 *
 * The CDP target list the worker streams is flat: it says which pages exist,
 * not which task space (the agent's own window and tab group) each page belongs
 * to. The runtime keeps that membership in `task-spaces.json`. This module only
 * ever reads it — it never reconciles, prunes or rewrites the file — so it is
 * safe to call from the worker's push loop and from the host.
 *
 * Imports node builtins only: the worker bundle is self-contained.
 */
import { stat, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export type TaskSpaceOwnership = 'agent' | 'agentDelegatedToUser' | 'user'

export interface TaskSpaceRecord {
  readonly id: string
  readonly name: string
  readonly ownership: TaskSpaceOwnership
  readonly targetIds: readonly string[]
}

/** The slim tag attached to each streamed page so the client can group them. */
export interface TaskSpaceTag {
  readonly id: string
  readonly name: string
  readonly ownership: TaskSpaceOwnership
}

const OWNERSHIPS: readonly TaskSpaceOwnership[] = ['agent', 'agentDelegatedToUser', 'user']

function asOwnership(value: unknown): TaskSpaceOwnership {
  return OWNERSHIPS.includes(value as TaskSpaceOwnership) ? (value as TaskSpaceOwnership) : 'agent'
}

/** Tolerant parse: unknown shapes and half-written files yield fewer records, never a throw. */
export function parseTaskSpaces(raw: unknown): TaskSpaceRecord[] {
  const spaces = raw && typeof raw === 'object' ? (raw as { spaces?: unknown }).spaces : undefined
  if (!Array.isArray(spaces)) return []
  const records: TaskSpaceRecord[] = []
  for (const value of spaces) {
    if (!value || typeof value !== 'object') continue
    const space = value as Record<string, unknown>
    if (typeof space.name !== 'string' || !Array.isArray(space.targetIds)) continue
    const rawId = space.id ?? space.taskId
    records.push({
      id: typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId) : space.name,
      name: space.name,
      ownership: asOwnership(space.ownership),
      targetIds: space.targetIds.filter((id): id is string => typeof id === 'string'),
    })
  }
  return records
}

/** One-shot read; `[]` when the file is absent or malformed. */
export async function readTaskSpaces(stateDir: string): Promise<TaskSpaceRecord[]> {
  try {
    return parseTaskSpaces(JSON.parse(await readFile(join(stateDir, 'task-spaces.json'), 'utf8')))
  } catch {
    return []
  }
}

/**
 * A reader for loops that run every ~500 ms: the file is stat-ed each call but
 * only re-parsed when its mtime or size moved.
 */
export function createTaskSpaceReader(stateDir: string): () => Promise<readonly TaskSpaceRecord[]> {
  let stamp = ''
  let cached: readonly TaskSpaceRecord[] = []
  return async () => {
    try {
      const info = await stat(join(stateDir, 'task-spaces.json'))
      const next = `${info.mtimeMs}:${info.size}`
      if (next === stamp) return cached
      cached = await readTaskSpaces(stateDir)
      stamp = next
    } catch {
      cached = []
      stamp = ''
    }
    return cached
  }
}

/** Attach each page's task space (first record that lists it wins). Pages in no space are left untouched. */
export function tagTargets<T extends { readonly targetId: string }>(
  targets: readonly T[],
  records: readonly TaskSpaceRecord[],
): Array<T & { space?: TaskSpaceTag }> {
  const owner = new Map<string, TaskSpaceTag>()
  for (const record of records) {
    const tag: TaskSpaceTag = { id: record.id, name: record.name, ownership: record.ownership }
    for (const targetId of record.targetIds) if (!owner.has(targetId)) owner.set(targetId, tag)
  }
  return targets.map((target) => {
    const tag = owner.get(target.targetId)
    return tag ? { ...target, space: tag } : { ...target }
  })
}
