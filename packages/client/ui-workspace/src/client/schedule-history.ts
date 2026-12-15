/** Workspace-only history: membership follows delivery ids, never titles or manual row order. */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ScheduleSessionIndex, ScheduleTaskMatchInfo } from './display-grouping.ts'
import type { GroupNode, SessionNode } from './tree.ts'

interface RunGroup {
  readonly key: string
  readonly task: ScheduleTaskMatchInfo
  readonly rows: ReadonlyMap<SessionId, SessionNode>
}

interface RunCandidates {
  readonly groups: readonly RunGroup[]
  readonly versions: ReadonlyMap<SessionId, number>
}

/**
 * Find unambiguous, independent runs in the same displayed Workspace. Missing human-prompt metadata is not evidence of automation.
 * @param groups - Expanded Workspace sections, before truncation.
 * @param list - Summary facts including manual follow-ups.
 * @param statuses - Live interaction and occupancy state.
 * @param index - Delivery history, or undefined when folding is disabled.
 * @returns Candidate sets and the versions that need an outcome check.
 */
export function scheduleCandidates(
  groups: readonly GroupNode[],
  list: SessionListState,
  statuses: SessionStatusSnapshot,
  index: ScheduleSessionIndex | undefined,
): RunCandidates {
  const versions = new Map<SessionId, number>()
  const candidates: RunGroup[] = []
  if (index === undefined || index.bySessionId.size === 0) return { groups: candidates, versions }
  for (const group of groups) {
    const runs = new Map<ScheduleTaskMatchInfo, Map<SessionId, SessionNode>>()
    for (const row of group.sessions) {
      const tasks = index.bySessionId.get(row.id)
      if (tasks?.length !== 1) continue
      const task = tasks[0]
      if (task?.fresh !== true || task.repeatedSessionIds?.has(row.id)) continue
      const summary = list.byId[row.id]
      const values = summary?.projectionValues
      const inbox = values?.inbox
      if (row.blank || row.pinned || row.archived || row.failed || row.running || summary?.running
        || row.runningSubagentCount > 0 || row.pendingInteraction !== undefined
        || statuses.get(row.id)?.pendingInteraction !== undefined
        || (inbox !== undefined && (inbox['next-turn'].length > 0 || inbox['next-step'].length > 0))
        || values?.sessionListMetadata?.lastPromptAt !== null) continue
      const rows = runs.get(task) ?? new Map<SessionId, SessionNode>()
      rows.set(row.id, row)
      runs.set(task, rows)
    }
    for (const [task, rows] of runs) {
      if (rows.size < 2) continue
      candidates.push({ key: JSON.stringify([group.key, task.scheduleId]), task, rows })
      for (const row of rows.values()) versions.set(row.id, row.updatedAt)
    }
  }
  return { groups: candidates, versions }
}

/** Earlier successful deliveries belonging to one visible Session. */
export interface RunHistory {
  readonly key: string
  readonly title: string
  readonly earlier: readonly SessionNode[]
}

/**
 * Remove only confirmed older successes from the outer row budget, preserving order for every other row.
 * @param groups - Source Workspace sections.
 * @param candidates - Versioned delivery candidates.
 * @param successes - Successful session versions, indexed by id.
 * @param current - Active Session to keep accessible.
 * @param reveal - Search navigation target, even before the destination opens.
 * @param expanded - Keep selected rows inside already expanded histories until the user collapses them.
 * @returns Unmodified or reduced sections and a history per anchor.
 */
export function foldScheduleHistory(
  groups: readonly GroupNode[],
  candidates: RunCandidates,
  successes: ReadonlyMap<SessionId, number>,
  current?: SessionId,
  reveal?: SessionId,
  expanded?: ReadonlySet<string>,
): { groups: readonly GroupNode[]; history: ReadonlyMap<SessionId, RunHistory> } {
  const history = new Map<SessionId, RunHistory>()
  const hidden = new Set<SessionId>()
  for (const { key, task, rows } of candidates.groups) {
    let anchor: SessionId | undefined
    const earlier: SessionNode[] = []
    for (const id of task.sessionIds) {
      const row = rows.get(id)
      if (row === undefined || successes.get(id) !== row.updatedAt) continue
      if (anchor === undefined) anchor = id
      else if (expanded?.has(key) || (id !== current && id !== reveal)) {
        earlier.push(row)
        hidden.add(id)
      }
    }
    if (anchor !== undefined && earlier.length > 0) history.set(anchor, { key, title: task.title, earlier })
  }
  if (hidden.size === 0) return { groups, history }
  return {
    groups: groups.map(group => ({ ...group, sessions: group.sessions.filter(row => !hidden.has(row.id)) })),
    history,
  }
}

/**
 * Insert past runs after the outer Workspace watermark, shared by rendering and drag validation.
 * @param rows - Visible outer rows.
 * @param history - Earlier successful deliveries by anchor.
 * @param expanded - Open history keys in this tree.
 * @returns Display order, including expanded history.
 */
export function withRunHistory(
  rows: readonly SessionNode[],
  history: ReadonlyMap<SessionId, RunHistory>,
  expanded: ReadonlySet<string>,
): readonly SessionNode[] {
  if (expanded.size === 0) return rows
  return rows.flatMap((row) => {
    const runs = history.get(row.id)
    return runs !== undefined && expanded.has(runs.key) ? [row, ...runs.earlier] : [row]
  })
}
