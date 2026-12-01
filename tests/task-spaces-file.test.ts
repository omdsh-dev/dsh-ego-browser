import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTaskSpaceReader, parseTaskSpaces, readTaskSpaces, tagTargets } from '../src/task-spaces-file.ts'

describe('parseTaskSpaces', () => {
  it('keeps id, name, ownership and page ids of well-formed records', () => {
    expect(parseTaskSpaces({ spaces: [
      { id: 3, name: 'dsh-agent-3f2a1b9c', ownership: 'agentDelegatedToUser', targetIds: ['a', 'b'] },
      { taskId: 'x7', name: 'Research', ownership: 'user', targetIds: ['c'] },
    ] })).toEqual([
      { id: '3', name: 'dsh-agent-3f2a1b9c', ownership: 'agentDelegatedToUser', targetIds: ['a', 'b'] },
      { id: 'x7', name: 'Research', ownership: 'user', targetIds: ['c'] },
    ])
  })

  it('falls back instead of throwing on partial or hostile content', () => {
    const parsed = parseTaskSpaces({ spaces: [
      { name: 'No id, odd owner', ownership: 'root', targetIds: ['a', 7, null, 'b'] },
      { name: 'Missing targets' },
      { targetIds: ['orphan'] },
      'not an object',
      null,
    ] })
    expect(parsed).toEqual([{ id: 'No id, odd owner', name: 'No id, odd owner', ownership: 'agent', targetIds: ['a', 'b'] }])
    for (const raw of [null, undefined, 42, 'x', [], {}, { spaces: 'nope' }]) expect(parseTaskSpaces(raw)).toEqual([])
  })
})

describe('task-spaces.json on disk', () => {
  let dir: string
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'ego-task-spaces-')) })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })
  const write = (value: unknown, mtime?: number) => writeFile(join(dir, 'task-spaces.json'), typeof value === 'string' ? value : JSON.stringify(value))
    .then(() => (mtime === undefined ? undefined : utimes(join(dir, 'task-spaces.json'), mtime, mtime)))

  it('reads nothing when the file is absent or half-written', async () => {
    expect(await readTaskSpaces(dir)).toEqual([])
    await write('{"spaces": [')
    expect(await readTaskSpaces(dir)).toEqual([])
  })

  it('re-parses only when the file changed, and forgets a removed file', async () => {
    const read = createTaskSpaceReader(dir)
    expect(await read()).toEqual([])

    await write({ spaces: [{ id: 1, name: 'one', targetIds: ['a'] }] }, 1_700_000_000)
    const first = await read()
    expect(first.map((space) => space.name)).toEqual(['one'])
    // Unchanged mtime + size: the very same array comes back (no re-parse, no new garbage every 500 ms tick).
    expect(await read()).toBe(first)

    await write({ spaces: [{ id: 1, name: 'one', targetIds: ['a'] }, { id: 2, name: 'two', targetIds: ['b'] }] }, 1_700_000_100)
    expect((await read()).map((space) => space.name)).toEqual(['one', 'two'])

    await rm(join(dir, 'task-spaces.json'))
    expect(await read()).toEqual([])
  })
})

describe('tagTargets', () => {
  const records = parseTaskSpaces({ spaces: [
    { id: 1, name: 'dsh-agent', ownership: 'agent', targetIds: ['a', 'shared'] },
    { id: 2, name: 'Research', ownership: 'user', targetIds: ['b', 'shared'] },
  ] })

  it('attaches the owning space and leaves pages in no space alone', () => {
    const targets = [{ targetId: 'a', url: 'https://a.example' }, { targetId: 'b' }, { targetId: 'loose' }]
    const tagged = tagTargets(targets, records)
    expect(tagged[0]).toEqual({ targetId: 'a', url: 'https://a.example', space: { id: '1', name: 'dsh-agent', ownership: 'agent' } })
    expect(tagged[1]!.space).toEqual({ id: '2', name: 'Research', ownership: 'user' })
    expect('space' in tagged[2]!).toBe(false)
    // Inputs are not mutated.
    expect('space' in targets[0]!).toBe(false)
  })

  it('gives a page listed by two spaces to the first one', () => {
    expect(tagTargets([{ targetId: 'shared' }], records)[0]!.space?.name).toBe('dsh-agent')
  })
})
