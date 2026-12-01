import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../src/config.ts'
import { knownWorkerState, makeEnsureWorker, noteViewportFitApplied, proxyFrom, proxyPost, readBrowserState, readTaskSpaceGroups, repairViewportFit, viewportFitHinted } from '../src/worker-client.ts'

describe('shared worker client', () => {
  let stateDir: string

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'ego-worker-client-'))
    vi.stubEnv('EGO_LINUX_STATE_DIR', stateDir)
    await mkdir(join(stateDir, 'ego-lite-linux'))
  })
  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(stateDir, { recursive: true, force: true })
  })

  it('reads browser liveness from the existing state directory without launching a worker', async () => {
    expect(await readBrowserState()).toEqual({ running: false })
    await writeFile(join(stateDir, 'browser.json'), JSON.stringify({ pid: process.pid, headless: true }))
    expect(await readBrowserState()).toEqual({ running: true, headless: true })
    await writeFile(join(stateDir, 'browser.json'), JSON.stringify({ pid: -1, headless: false }))
    expect(await readBrowserState()).toEqual({ running: false, headless: false })
    await writeFile(join(stateDir, 'browser.json'), 'invalid')
    expect(await readBrowserState()).toEqual({ running: false })
  })

  it('reads task-space membership without creating or modifying state, and tolerates absent or malformed metadata', async () => {
    expect(await readTaskSpaceGroups()).toEqual([])
    await writeFile(join(stateDir, 'task-spaces.json'), JSON.stringify({ spaces: [
      { name: 'Research', targetIds: ['a', 'b'] }, { name: 'Writing', targetIds: ['c', 123] }, { name: 'Broken' },
    ] }))
    expect(await readTaskSpaceGroups()).toEqual([{ name: 'Research', targetIds: ['a', 'b'] }, { name: 'Writing', targetIds: ['c'] }])
    await writeFile(join(stateDir, 'task-spaces.json'), '{partial write')
    expect(await readTaskSpaceGroups()).toEqual([])
  })

  it('keeps construction lazy and backs off failed launches', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(100_000)
    const spawn = vi.fn(() => { throw new Error('browser unavailable') })
    const ensure = makeEnsureWorker({ subprocess: { spawn } } as never, resolveConfig({}), null)
    expect(spawn).not.toHaveBeenCalled()
    expect(await ensure()).toBeNull()
    expect(await ensure()).toBeNull()
    vi.setSystemTime(108_000)
    expect(await ensure()).toBeNull()
    expect(spawn).toHaveBeenCalledTimes(1)
    // First failure doubles the backoff to 16s.
    vi.setSystemTime(116_000)
    expect(await ensure()).toBeNull()
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it('reuses the live worker and preserves the existing cast-state path', async () => {
    await writeFile(join(stateDir, 'ego-cast.json'), JSON.stringify({ port: 41234, pid: process.pid }))
    const fetcher = vi.fn(async (_input: string, _init?: RequestInit) => new Response(JSON.stringify({ workerOk: true })))
    vi.stubGlobal('fetch', fetcher)
    const spawn = vi.fn()
    const ensure = makeEnsureWorker({ subprocess: { spawn } } as never, resolveConfig({}), null)
    expect(await knownWorkerState()).toEqual({ port: 41234, pid: process.pid })
    expect(await ensure()).toBe(41234)
    expect(spawn).not.toHaveBeenCalled()
    expect(fetcher.mock.calls[0]?.[0]).toBe('http://127.0.0.1:41234/api/health')
  })

  it('preserves GET failure semantics, POST status, and default/custom timeouts', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response('{"spaces":[]}'))
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(new Response('not json', { status: 409 }))
      .mockRejectedValueOnce(new Error('unreachable'))
    vi.stubGlobal('fetch', fetcher)
    expect(await proxyFrom(1234, '/api/spaces')).toEqual({ spaces: [] })
    expect(await proxyFrom(1234, '/api/spaces')).toBeNull()
    expect(await proxyPost(1234, '/api/close', { targetId: 'closed' }, 1700)).toEqual({ status: 409, body: { ok: false, error: 'worker returned 409' } })
    expect(await proxyPost(1234, '/api/flush', {})).toBeNull()
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([4000, 4000, 1700, 4000])
  })
})

describe('viewport fit repair hook', () => {
  let stateDir: string
  const jsonResponse = (body: unknown) => new Response(JSON.stringify(body))

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'ego-worker-repair-'))
    vi.stubEnv('EGO_LINUX_STATE_DIR', stateDir)
    // The hint is module state: with no worker on record a pending hint is dropped, so every test starts disarmed.
    await repairViewportFit()
    expect(viewportFitHinted()).toBe(false)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(stateDir, { recursive: true, force: true })
  })

  const liveWorker = (port = 41235) => writeFile(join(stateDir, 'ego-cast.json'), JSON.stringify({ port, pid: process.pid }))

  it('does nothing, not even a state-file read or a request, until a fit was applied', async () => {
    await liveWorker()
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    await repairViewportFit()
    expect(fetcher).not.toHaveBeenCalled()
    expect(viewportFitHinted()).toBe(false)
  })

  it('asks the running worker to repair once a fit was applied, and stays armed while the worker still holds one', async () => {
    await liveWorker(41235)
    const fetcher = vi.fn(async () => jsonResponse({ ok: true, fits: 1, repaired: ['T1'] }))
    vi.stubGlobal('fetch', fetcher)
    noteViewportFitApplied()
    expect(viewportFitHinted()).toBe(true)
    await repairViewportFit()
    await repairViewportFit()
    expect(fetcher).toHaveBeenCalledTimes(2)
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://127.0.0.1:41235/api/viewport/repair')
    expect(init.method).toBe('POST')
    expect(viewportFitHinted()).toBe(true)
  })

  it('disarms once the worker reports it holds no fit, so later scripts cost nothing', async () => {
    await liveWorker()
    const fetcher = vi.fn(async () => jsonResponse({ ok: true, fits: 0, repaired: [] }))
    vi.stubGlobal('fetch', fetcher)
    noteViewportFitApplied()
    await repairViewportFit()
    expect(viewportFitHinted()).toBe(false)
    await repairViewportFit()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('disarms without a request when no worker is running (the override died with it), and never starts one', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    noteViewportFitApplied()
    await repairViewportFit() // no ego-cast.json at all
    expect(viewportFitHinted()).toBe(false)
    noteViewportFitApplied()
    await writeFile(join(stateDir, 'ego-cast.json'), JSON.stringify({ port: 41236, pid: -1 }))
    await repairViewportFit() // a stale file whose pid is gone
    expect(viewportFitHinted()).toBe(false)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('stays armed when a fit was applied while the repair request was still on its way', async () => {
    await liveWorker()
    // The worker answered "no fits" for a moment before the apply; the hint must not follow that stale answer.
    vi.stubGlobal('fetch', vi.fn(async () => {
      noteViewportFitApplied()
      return jsonResponse({ ok: true, fits: 0, repaired: [] })
    }))
    noteViewportFitApplied()
    await repairViewportFit()
    expect(viewportFitHinted()).toBe(true)
    // The next round trip carries no apply with it and is believed.
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ok: true, fits: 0, repaired: [] })))
    await repairViewportFit()
    expect(viewportFitHinted()).toBe(false)
  })

  it('stays armed when a fit was applied while the worker state was being read', async () => {
    // No worker on record when the check started; an apply lands before it concludes there is none.
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    noteViewportFitApplied()
    const checking = repairViewportFit()
    noteViewportFitApplied()
    await checking
    expect(viewportFitHinted()).toBe(true)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('stays armed and does not throw when the worker cannot be reached right now', async () => {
    await liveWorker()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')))
    noteViewportFitApplied()
    await expect(repairViewportFit()).resolves.toBeUndefined()
    expect(viewportFitHinted()).toBe(true)
  })
})
