/** Regressions for history identity, visibility exceptions, and side-effect-free ordering. */
import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { GroupNode, SessionNode } from '../src/client/tree.ts'
import type { ScheduleSessionIndex, ScheduleTaskMatchInfo } from '../src/client/display-grouping.ts'
import { foldScheduleHistory, scheduleCandidates, withRunHistory } from '../src/client/schedule-history.ts'

const sid = (id: string) => brandString<SessionId>(id)
const row = (id: string, extra?: Partial<SessionNode>): SessionNode => ({
  id: sid(id), title: 'Routine', blank: false, running: false, runningSubagentCount: 0, completed: false,
  failed: false, pinned: false, archived: false, updatedAt: 42, ...extra,
})
const ws = (sessions: SessionNode[], key = 'one'): GroupNode => ({
  key, workspaceId: undefined, createdAt: undefined, cwd: undefined, label: key, expanded: true,
  containsCurrent: false, sessionCount: sessions.length, sessions,
})
const task = (ids: string[], extra?: Partial<ScheduleTaskMatchInfo>): ScheduleTaskMatchInfo => ({
  title: 'Routine', scheduleId: 'timer', fresh: true, sessionIds: new Set(ids.map(sid)), ...extra,
})

function sample(groups: GroupNode[], ...tasks: ScheduleTaskMatchInfo[]) {
  const rows = groups.flatMap(group => group.sessions)
  const ids = rows.map(node => node.id)
  const summaries = rows.map(({ id, updatedAt }): SessionSummary => ({
    id, updatedAt, retainedBy: {}, displayTitle: 'Routine', running: false, blank: false,
    ...(id === 'unknown' ? {} : {
      projectionValues: {
        sessionListMetadata: { blank: false, lastPromptAt: id === 'human' ? 0 : null },
      },
    }),
  }))
  const list: SessionListState = {
    ids, phase: 'ready', projectionsBySession: {}, byId: Object.fromEntries(summaries.map(item => [item.id, item])),
  }
  const index: ScheduleSessionIndex = {
    tasks, byId: new Map(tasks.map(t => [t.scheduleId, t])),
    bySessionId: new Map(ids.map(id => [id, tasks.filter(t => t.sessionIds.has(id))])),
  }
  return scheduleCandidates(groups, list, new Map(), index)
}

describe('scheduled run history', () => {
  it('keeps the selected history row in place and promotes it when the disclosure closes', () => {
    const groups = [ws([row('older'), row('latest')])]
    const candidates = sample(groups, task(['latest', 'older']))
    const expanded = new Set(candidates.groups.map(g => g.key))
    const open = foldScheduleHistory(groups, candidates, candidates.versions, sid('older'), undefined, expanded)
    expect(open.history.get(sid('latest'))?.earlier.map(item => item.id)).toEqual(['older'])
    expect(withRunHistory(open.groups[0]!.sessions, open.history, expanded).map(item => item.id))
      .toEqual(['latest', 'older'])
    const closed = foldScheduleHistory(groups, candidates, candidates.versions, sid('older'))
    expect(closed.groups[0]!.sessions).toHaveLength(2)
  })

  it('uses receipt order, not manual row order, title, or last update; expanded rows retain their ids', () => {
    const groups = [ws([row('old', { updatedAt: 51 }), row('same-title'), row('middle'), row('latest')])]
    const candidates = sample(groups, task(['latest', 'middle', 'old']))
    const { groups: folded, history } = foldScheduleHistory(groups, candidates, candidates.versions)
    expect(folded[0]!.sessions.map(item => item.id)).toEqual(['same-title', 'latest'])
    const key = history.get(sid('latest'))!.key
    expect(withRunHistory(folded[0]!.sessions, history, new Set([key])).map(item => item.id))
      .toEqual(['same-title', 'latest', 'middle', 'old'])
    expect(groups[0]!.sessions).toHaveLength(4)
  })

  it('does not group shared, reused, pinned, already archived, busy, failed, unknown or human sessions', () => {
    const rows = [
      row('old'), row('latest'), row('shared'), row('unknown'), row('human'), row('reused'),
      row('pin', { pinned: true }), row('bad', { failed: true }), row('busy', { running: true }),
      row('archived', { archived: true }), row('approval', { pendingInteraction: 'approval' }),
      row('child', { runningSubagentCount: 1 }),
    ]
    const entry = task(rows.map(r => r.id), { repeatedSessionIds: new Set([sid('reused')]) })
    const candidates = sample([ws(rows)], entry, task(['shared'], { scheduleId: 'other' }))
    expect([...candidates.versions.keys()]).toEqual(['old', 'latest'])
  })

  it('never groups across workspaces or for tasks that reuse a session', () => {
    const tasks = task(['a', 'b'])
    expect(sample([ws([row('a')]), ws([row('b')], 'two')], tasks).versions.size).toBe(0)
    expect(sample([ws([row('a'), row('b')])], { ...tasks, fresh: false }).versions.size).toBe(0)
  })

  it('keeps current, search, failed reads, and stale confirmations visible', () => {
    const ids = ['latest', 'current', 'reveal', 'stale', 'failed', 'old']
    const groups = [ws(ids.map(id => row(id)))]
    const candidates = sample(groups, task(ids))
    const successes = new Map(candidates.versions).set(sid('stale'), 41)
    successes.delete(sid('failed'))
    const { groups: result } = foldScheduleHistory(groups, candidates, successes, sid('current'), sid('reveal'))
    expect(result[0]!.sessions.map(item => item.id)).toEqual(ids.slice(0, 5))
  })
})
