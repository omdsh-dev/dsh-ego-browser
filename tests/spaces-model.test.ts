import { describe, expect, it } from 'vitest'
import {
  fitIsCurrent, fitsToRelease, fitTarget, groupPages, initialView, isBlankPage, isPageLive, leadPage, pageFit, pageSubtitle,
  scopeGroups, scopePages, sessionSpaceSuffix, spaceLabel, stillBudget, stillNeedsFetch, thumbKey,
  type LabelStrings, type PageInfo,
} from '../src/client/spaces-model.ts'
import { spaceNameForSession } from '../src/index.ts'

const NOW = 1_000_000
const WINDOW = 3000
const tag = (id: string, name: string, ownership: 'agent' | 'user' | 'agentDelegatedToUser' = 'agent') => ({ id, name, ownership })
const page = (targetId: string, extra: Partial<PageInfo> = {}): PageInfo => ({ targetId, url: 'https://example.com/' + targetId, title: targetId, ...extra })

describe('groupPages', () => {
  it('returns nothing for no pages', () => {
    expect(groupPages([], NOW, WINDOW)).toEqual([])
  })

  it('folds one task space into one card and keeps the worker order of its pages', () => {
    const pages = [
      page('a1', { space: tag('1', 'dsh-agent-3f2a1b9c'), active: true }),
      page('b1', { space: tag('2', 'dsh-agent-77aa00ff') }),
      page('a2', { space: tag('1', 'dsh-agent-3f2a1b9c') }),
    ]
    const groups = groupPages(pages, NOW, WINDOW)
    expect(groups.map((g) => [g.id, g.pages.map((p) => p.targetId)])).toEqual([['1', ['a1', 'a2']], ['2', ['b1']]])
    expect(groups[0]!.kind).toBe('space')
    expect(groups[0]!.ownership).toBe('agent')
  })

  it('shows spaces in creation order no matter which one the agent touched last', () => {
    const pages = [
      page('x', { space: tag('10', 'late'), active: true, lastActive: NOW }),
      page('y', { space: tag('2', 'early') }),
      page('z', { space: tag('7', 'middle') }),
    ]
    expect(groupPages(pages, NOW, WINDOW).map((g) => g.id)).toEqual(['2', '7', '10'])
  })

  it('puts named spaces after numbered ones, and untagged pages last, when some pages are tagged', () => {
    const pages = [
      page('loose'),
      page('named', { space: tag('research', 'Research', 'user') }),
      page('num', { space: tag('4', 'dsh-agent') }),
    ]
    const groups = groupPages(pages, NOW, WINDOW)
    expect(groups.map((g) => [g.id, g.kind])).toEqual([['4', 'space'], ['research', 'space'], ['~other', 'other']])
    expect(groups[2]!.ownership).toBeNull()
  })

  it('makes one default group when the worker sent no task-space data at all (older worker)', () => {
    const groups = groupPages([page('a'), page('b')], NOW, WINDOW)
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ id: '~default', kind: 'default', ownership: null })
    expect(groups[0]!.pages).toHaveLength(2)
  })

  it('is live only while frames are fresh, and reports a captcha anywhere in the space', () => {
    const fresh = groupPages([page('a', { space: tag('1', 's'), lastActive: NOW - 1000 })], NOW, WINDOW)[0]!
    const stale = groupPages([page('a', { space: tag('1', 's'), lastActive: NOW - 9000 })], NOW, WINDOW)[0]!
    const never = groupPages([page('a', { space: tag('1', 's'), lastActive: 0 })], NOW, WINDOW)[0]!
    expect([fresh.live, stale.live, never.live]).toEqual([true, false, false])
    const guarded = groupPages([page('a', { space: tag('1', 's') }), page('b', { space: tag('1', 's'), humanCheck: { detected: true } })], NOW, WINDOW)[0]!
    expect(guarded.captcha).toBe(true)
    expect(guarded.lastActive).toBe(0)
  })
})

describe('leadPage', () => {
  it('prefers the page the agent is on, then the freshest stream, then the newest real page', () => {
    expect(leadPage([page('a'), page('b', { active: true }), page('c', { lastActive: 5 })]).targetId).toBe('b')
    expect(leadPage([page('a', { lastActive: 3 }), page('b', { lastActive: 9 }), page('c')]).targetId).toBe('b')
    // Nothing streamed: skip the blank anchor the space was created with.
    expect(leadPage([page('anchor', { url: 'about:blank' }), page('real')]).targetId).toBe('real')
    expect(leadPage([page('old'), page('anchor', { url: 'about:blank' })]).targetId).toBe('old')
    expect(leadPage([page('only', { url: 'about:blank' })]).targetId).toBe('only')
  })
})

describe('spaceLabel', () => {
  const strings: LabelStrings = { defaultName: 'Default', otherName: 'Other pages', session: (id) => `Session ${id}` }
  it('translates the names DSH generates and leaves everything else as written', () => {
    expect(spaceLabel({ kind: 'space', name: 'dsh-agent' }, strings)).toBe('Default')
    expect(spaceLabel({ kind: 'space', name: 'dsh-agent-3f2a1b9c' }, strings)).toBe('Session 3f2a1b9c')
    expect(spaceLabel({ kind: 'space', name: 'Research' }, strings)).toBe('Research')
    expect(spaceLabel({ kind: 'space', name: 'dsh-agent-' }, strings)).toBe('dsh-agent-')
    expect(spaceLabel({ kind: 'space', name: '' }, strings)).toBe('Default')
    expect(spaceLabel({ kind: 'default', name: '' }, strings)).toBe('Default')
    expect(spaceLabel({ kind: 'other', name: '' }, strings)).toBe('Other pages')
  })
})

describe('pageSubtitle / thumbKey / initialView', () => {
  it('shortens web addresses for a card and hides blank pages', () => {
    expect(pageSubtitle('https://www.example.com/')).toBe('example.com')
    expect(pageSubtitle('https://example.com/docs/a?x=1')).toBe('example.com/docs/a?x=1')
    expect(pageSubtitle('about:blank')).toBe('')
    expect(pageSubtitle(undefined)).toBe('')
    expect(pageSubtitle('chrome://settings')).toBe('chrome://settings')
    expect(pageSubtitle('not a url')).toBe('not a url')
  })

  it('treats a navigation or retitle as a new still, and nothing else', () => {
    expect(thumbKey({ url: 'https://a.test/', title: 'A' })).toBe(thumbKey({ url: 'https://a.test/', title: 'A' }))
    expect(thumbKey({ url: 'https://a.test/', title: 'A' })).not.toBe(thumbKey({ url: 'https://a.test/b', title: 'A' }))
    expect(thumbKey({ url: 'https://a.test/', title: 'A' })).not.toBe(thumbKey({ url: 'https://a.test/', title: 'B' }))
  })

  it('opens the live view for one page and the card overview for several', () => {
    expect([initialView(0), initialView(1), initialView(2), initialView(5)]).toEqual(['focus', 'focus', 'grid', 'grid'])
  })
})

describe('stillBudget / stillNeedsFetch (M3: no evict→refetch loop)', () => {
  it('grows the still budget with the live page count, so a live page is never evicted', () => {
    // 24 is the fixed floor; 25+ pages must not evict one and immediately re-request it
    expect([stillBudget(0, 24), stillBudget(5, 24), stillBudget(24, 24)]).toEqual([24, 24, 24])
    expect([stillBudget(25, 24), stillBudget(30, 24), stillBudget(200, 24)]).toEqual([25, 30, 200])
  })

  it('treats a fetched still as fetched even after the LRU budget evicted its bitmap', () => {
    // fetched for this exact key → skip, whether or not the bitmap survived
    expect(stillNeedsFetch({ fetchedKey: 'k' }, 'k', 1000, 20_000)).toBe(false)
    // fetched for an older navigation → this key still needs a request
    expect(stillNeedsFetch({ fetchedKey: 'old' }, 'k', 1000, 20_000)).toBe(true)
    // nothing known yet
    expect(stillNeedsFetch({}, 'k', 1000, 20_000)).toBe(true)
  })

  it('skips a still that is already queued or in flight', () => {
    expect(stillNeedsFetch({ pendingKey: 'k' }, 'k', 1000, 20_000)).toBe(false)
    expect(stillNeedsFetch({ pendingKey: 'other' }, 'k', 1000, 20_000)).toBe(true)
  })

  it('backs off after a failure for the same key, and tries again after the window or on a new key', () => {
    const failed = { key: 'k', at: 1000 }
    expect(stillNeedsFetch({ failed }, 'k', 5000, 20_000)).toBe(false)
    expect(stillNeedsFetch({ failed }, 'k', 21_001, 20_000)).toBe(true)
    expect(stillNeedsFetch({ failed }, 'other', 5000, 20_000)).toBe(true)
    // a later successful fetch outranks the earlier failure
    expect(stillNeedsFetch({ fetchedKey: 'k', failed }, 'k', 5000, 20_000)).toBe(false)
  })
})

describe('sessionSpaceSuffix', () => {
  it('stays in step with the host rule that names a conversation\'s space', () => {
    // The browser bundle cannot import the host half, so this pins the copy.
    const ids = ['session-faaebd59-1111-2222', 'session-aa/bb cc!dd', 'abcdefghijklmnop', 'session-', '!!!', '', 'x', 'Üñí-çødé_12345678']
    for (const id of ids) {
      const host = spaceNameForSession(id, 'dsh-agent', true)
      const suffix = sessionSpaceSuffix(id)
      expect(host).toBe(suffix === '' ? 'dsh-agent' : `dsh-agent-${suffix}`)
    }
    expect(sessionSpaceSuffix(undefined)).toBe('')
    expect(sessionSpaceSuffix(null)).toBe('')
  })
})

describe('scopeGroups / scopePages', () => {
  const mineName = 'dsh-agent-3f2a1b9c'
  const SESSION = 'session-3f2a1b9c-0000'
  const build = (pages: PageInfo[]) => groupPages(pages, NOW, WINDOW)

  it('narrows to the conversation\'s own space and keeps the rest one tap away', () => {
    const pages = [
      page('m1', { space: tag('1', mineName) }),
      page('m2', { space: tag('1', mineName) }),
      page('o1', { space: tag('2', 'dsh-agent-77aa00ff') }),
      page('loose'),
    ]
    const scope = scopeGroups(build(pages), SESSION)
    expect(scope.scoped).toBe(true)
    expect(scope.mine?.name).toBe(mineName)
    expect(scope.others.map((g) => g.name)).toEqual(['dsh-agent-77aa00ff'])
    expect(scopePages(scope, pages).map((p) => p.targetId)).toEqual(['m1', 'm2'])
  })

  it('has no pages of its own until the conversation opens one, even when other spaces exist', () => {
    const pages = [page('o1', { space: tag('2', 'dsh-agent-77aa00ff') }), page('d1', { space: tag('3', 'dsh-agent') })]
    const scope = scopeGroups(build(pages), SESSION)
    expect(scope.scoped).toBe(true)
    expect(scope.mine).toBeNull()
    expect(scope.others).toHaveLength(2)
    expect(scopePages(scope, pages)).toEqual([])
  })

  it('treats the shared space as its own when no conversation has a space of its own', () => {
    const pages = [page('s1', { space: tag('1', 'dsh-agent') }), page('r1', { space: tag('2', 'Research', 'user') })]
    const scope = scopeGroups(build(pages), SESSION)
    expect(scope.scoped).toBe(true)
    expect(scope.mine?.name).toBe('dsh-agent')
    expect(scope.others.map((g) => g.name)).toEqual(['Research'])
  })

  it('uses the configured space name and switches to the shared space when configured', () => {
    const groups = build([
      page('mine', { space: tag('1', 'work-3f2a1b9c') }),
      page('other', { space: tag('2', 'work-77aa00ff') }),
      page('shared', { space: tag('3', 'work') }),
    ])
    expect(scopeGroups(groups, SESSION, 'work', true).mine?.id).toBe('1')
    expect(scopeGroups(groups, SESSION, 'work', false).mine?.id).toBe('3')
    expect(scopeGroups(groups, SESSION, 3, false).mine?.id).toBe('3')
  })

  it('does not attribute anything when it does not know the conversation', () => {
    const pages = [page('a', { space: tag('1', mineName) }), page('b', { space: tag('2', 'dsh-agent-77aa00ff') })]
    for (const id of [undefined, null, '']) {
      const scope = scopeGroups(build(pages), id)
      expect(scope.scoped).toBe(false)
      expect(scope.mine).toBeNull()
      expect(scope.others).toEqual([])
      expect(scopePages(scope, pages)).toBe(pages)
    }
  })

  it('shows every page when the worker sent no task-space data (older worker)', () => {
    const pages = [page('a'), page('b')]
    const scope = scopeGroups(build(pages), SESSION)
    expect(scope.scoped).toBe(false)
    expect(scope.mine?.kind).toBe('default')
    expect(scope.others).toEqual([])
    expect(scopePages(scope, pages).map((p) => p.targetId)).toEqual(['a', 'b'])
  })

  it('copes with an empty browser', () => {
    const scope = scopeGroups([], SESSION)
    expect(scope).toEqual({ mine: null, others: [], scoped: true })
    expect(scopePages(scope, [])).toEqual([])
  })
})

describe('isPageLive', () => {
  it('is live while the agent touched the page within the window', () => {
    expect(isPageLive({ lastActive: NOW - 100 }, NOW, WINDOW)).toBe(true)
    expect(isPageLive({ lastActive: NOW - WINDOW }, NOW, WINDOW)).toBe(true)
    expect(isPageLive({ lastActive: NOW - WINDOW - 1 }, NOW, WINDOW)).toBe(false)
    expect(isPageLive({}, NOW, WINDOW)).toBe(false)
    expect(isPageLive({ lastActive: 0 }, NOW, WINDOW)).toBe(false)
  })
})

describe('fit to the panel', () => {
  it('reads the emulated viewport a page reports and ignores garbage', () => {
    expect(pageFit({})).toBeNull()
    expect(pageFit({ fit: null })).toBeNull()
    expect(pageFit({ fit: { width: 400, height: 700 } })).toEqual({ width: 400, height: 700 })
    expect(pageFit({ fit: { width: 400.4, height: 699.6, deviceScaleFactor: 2 } })).toEqual({ width: 400, height: 700, deviceScaleFactor: 2 })
    expect(pageFit({ fit: { width: 0, height: 700 } })).toBeNull()
    expect(pageFit({ fit: { width: Number.NaN, height: 700 } })).toBeNull()
    expect(pageFit({ fit: { width: 400, height: -1 } })).toBeNull()
  })

  it('emulates the stage size in whole CSS pixels, and nothing while the stage is hidden or tiny', () => {
    expect(fitTarget(419.6, 702.2)).toEqual({ width: 420, height: 702 })
    expect(fitTarget(0, 0)).toBeNull()
    expect(fitTarget(239, 700)).toBeNull()
    expect(fitTarget(400, 159)).toBeNull()
    expect(fitTarget(240, 160)).toEqual({ width: 240, height: 160 })
    expect(fitTarget(Number.NaN, 700)).toBeNull()
    expect(fitTarget(400, Number.POSITIVE_INFINITY)).toBeNull()
  })

  it('leaves an emulation alone while it is within a couple of pixels of the stage', () => {
    const target = { width: 420, height: 700 }
    expect(fitIsCurrent(null, target)).toBe(false)
    expect(fitIsCurrent({ width: 420, height: 700 }, target)).toBe(true)
    expect(fitIsCurrent({ width: 418, height: 702 }, target)).toBe(true)
    expect(fitIsCurrent({ width: 417, height: 700 }, target)).toBe(false)
    expect(fitIsCurrent({ width: 420, height: 697 }, target)).toBe(false)
    expect(fitIsCurrent({ width: 417, height: 700 }, target, 5)).toBe(true)
  })
})

describe('fitsToRelease', () => {
  it('hands back every fitted page except the one still watched live', () => {
    expect(fitsToRelease('a', ['a', 'b', 'c']).sort()).toEqual(['b', 'c'])
    expect(fitsToRelease('z', ['a'])).toEqual(['a'])
  })

  it('hands back everything when no page is watched (overview, hidden panel)', () => {
    expect(fitsToRelease(null, new Set(['a', 'b'])).sort()).toEqual(['a', 'b'])
  })

  it('has nothing to give back when nothing was fitted', () => {
    expect(fitsToRelease('a', [])).toEqual([])
    expect(fitsToRelease(null, new Set())).toEqual([])
  })
})

describe('isBlankPage', () => {
  it('is true only for a page that has no address yet', () => {
    expect(isBlankPage(undefined)).toBe(true)
    expect(isBlankPage('')).toBe(true)
    expect(isBlankPage('about:blank')).toBe(true)
  })

  it('is false for anything with an address, including browser-internal ones', () => {
    expect(isBlankPage('https://example.com/')).toBe(false)
    expect(isBlankPage('chrome://settings')).toBe(false)
    expect(isBlankPage('about:srcdoc')).toBe(false)
  })

  it('agrees with pageSubtitle, which shows nothing for a blank page', () => {
    for (const url of [undefined, '', 'about:blank']) expect(pageSubtitle(url)).toBe('')
  })
})
