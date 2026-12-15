// @vitest-environment jsdom
/** Unit tests for the cross-Workspace display-grouping engine, store, and schedule observer. */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ScheduleCatalogEntry, ScheduleId } from '@deepseek-ai/dsh-schedule/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { StaticRemoteAccess, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  buildScheduleSessionIndex, extractScheduleBaseTitle, findSessionScheduleContext, matchesScheduleTitle,
  mergeDisplayGrouping, normalizeDisplayPath, parseDisplayGroupingJson, pathMatches, projectDisplayWorkspaces,
  resolveRestoreMode, ruleMatchesSession, serializeDisplayGroupingJson, targetForWorkspace,
} from '../src/client/display-grouping.ts'
import { observeScheduleSessionIndex } from '../src/client/schedule-catalog.ts'
import { createWorkspaceViewStore } from '../src/client/stores.ts'
import { deriveGroups, deriveSearchResults, sessionSearchIndex } from '../src/client/tree.ts'

const sid = (id: string) => brandString<SessionId>(id)
const wid = (id: string) => brandString<WorkspaceId>(id)
const scid = (id: string) => brandString<ScheduleId>(id)

const summary = (id: string, overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id: sid(id),
  title: overrides.title ?? id,
  displayTitle: overrides.displayTitle ?? id,
  running: false,
  blank: false,
  updatedAt: overrides.updatedAt ?? 1000,
  retainedBy: {},
  ...overrides,
})

const listOf = (items: readonly SessionSummary[]): SessionListState => ({
  ids: items.map(item => item.id),
  byId: Object.fromEntries(items.map(item => [item.id, item])),
  phase: 'ready',
  projectionsBySession: {},
})

const workspace = (id: string, path: string, sessionIds: readonly string[], title = id): WorkspaceView => ({
  workspaceId: wid(id),
  path,
  title,
  sessionIds: sessionIds.map(sid),
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
})

afterEach(() => {
  localStorage.clear()
})

describe('display-grouping path and schedule helpers', () => {
  it('normalizes Windows and POSIX paths consistently and checks subdirectories', () => {
    expect(normalizeDisplayPath('D:\\Work\\Ops\\')).toBe('d:/work/ops')
    expect(normalizeDisplayPath('d:/work/ops/')).toBe('d:/work/ops')
    expect(normalizeDisplayPath('\\\\server\\share\\dir\\')).toBe('//server/share/dir')
    expect(normalizeDisplayPath('/srv/ops/')).toBe('/srv/ops')
    expect(normalizeDisplayPath('/')).toBe('/')
    expect(pathMatches('D:\\Work\\Ops\\Sub', 'd:/work/ops', false)).toBe(false)
    expect(pathMatches('D:\\Work\\Ops\\Sub', 'd:/work/ops', true)).toBe(true)
    expect(pathMatches('/srv/ops-other', '/srv/ops', true)).toBe(false)
    expect(pathMatches('/srv/ops/child', '/srv/ops', true)).toBe(true)
  })

  it('extracts and matches scheduled-run titles for historical and future deliveries', () => {
    expect(extractScheduleBaseTitle('Daily Audit · 2026-12-15 09:00')).toBe('Daily Audit')
    expect(extractScheduleBaseTitle('Plain chat title')).toBeUndefined()
    expect(matchesScheduleTitle('Daily Audit', 'Daily Audit')).toBe(true)
    expect(matchesScheduleTitle('Daily Audit · 2026-12-16 09:00', 'Daily Audit')).toBe(true)
    expect(matchesScheduleTitle('Daily Audit Extra', 'Daily Audit')).toBe(false)
  })
})

describe('projectDisplayWorkspaces', () => {
  const wsOps = workspace('ws-ops', '/projects/ops', ['hist-1', 'future-1', 'plain-1'], 'Ops')
  const wsApp = workspace('ws-app', '/projects/app', ['app-1'], 'App')
  const workspaces = [wsOps, wsApp]

  it('regroups sessions for display without mutating Host workspaces or actual execution cwd', () => {
    const s1 = summary('hist-1', { title: 'Daily Audit · 2026-12-10 09:00', cwd: '/projects/ops' })
    const s2 = summary('plain-1', { title: 'Plain', cwd: '/projects/ops' })
    const s3 = summary('app-1', { title: 'App chat', cwd: '/projects/app' })
    const list = listOf([s1, s2, s3])

    const projected = projectDisplayWorkspaces(workspaces, list, {
      sessions: { 'hist-1': targetForWorkspace(wsApp) },
    })

    // Original Host inputs remain completely unchanged.
    expect(wsOps.sessionIds).toEqual([sid('hist-1'), sid('future-1'), sid('plain-1')])
    expect(s1.cwd).toBe('/projects/ops')

    // Display projection moves only hist-1 under ws-app and records assignment facts.
    expect(projected.workspaces.find(w => w.workspaceId === wid('ws-ops'))?.sessionIds).toEqual([sid('future-1'), sid('plain-1')])
    expect(projected.workspaces.find(w => w.workspaceId === wid('ws-app'))?.sessionIds).toEqual([sid('app-1'), sid('hist-1')])
    expect(projected.assignments.get(sid('hist-1'))).toEqual({
      targetWorkspaceId: wid('ws-app'),
      originalWorkspaceId: wid('ws-ops'),
      originalWorkspaceLabel: 'Ops',
      source: 'local-session',
    })

    const groups = deriveGroups(
      list,
      projected.workspaces,
      { pinnedSessionIds: [], archivedSessionIds: [], archivedFilter: 'default' },
      new Map(),
      { expandedGroups: [wid('ws-ops'), wid('ws-app')] },
      projected.assignments,
    )
    const appGroup = groups.find(g => g.workspaceId === wid('ws-app'))
    const movedNode = appGroup?.sessions.find(s => s.id === sid('hist-1'))
    expect(movedNode?.cwd).toBe('/projects/ops')
    expect(movedNode?.displayGrouped).toBe(true)
    expect(movedNode?.originalWorkspaceLabel).toBe('Ops')

    const idx = sessionSearchIndex(list, projected.workspaces, [], 'default', undefined, projected.assignments)
    const byActualCwd = deriveSearchResults(
      list, projected.workspaces, '/projects/ops', [], 'default', new Map(), { items: [], hasMore: false }, 20, idx, projected.assignments,
    )
    expect(byActualCwd.items.find(i => i.id === sid('hist-1'))).toMatchObject({
      workspace: 'App',
      actualCwd: '/projects/ops',
    })
  })

  it('applies schedule rules to both historical deliveries and newly arriving future sessions', () => {
    const task: ScheduleCatalogEntry = {
      id: scid('sched-daily'),
      kind: 'daily',
      title: 'Daily Audit',
      prompt: 'run audit',
      time: '09:00:00.000',
      timeZone: 'UTC',
      scheduledAt: '2026-12-16T09:00:00.000Z',
      target: { kind: 'new', create: { cwd: '/projects/ops' } },
      involvedSessionIds: [],
      status: 'active',
      lastDelivery: {
        scheduledAt: '2026-12-15T09:00:00.000Z',
        deliveredAt: '2026-12-15T09:00:01.000Z',
        messageId: 'm-1' as never,
        targetSessionId: sid('future-1'),
      },
    }
    const scheduleIndex = buildScheduleSessionIndex([task], { 'sched-daily': [sid('hist-1')] })
    const hist = summary('hist-1', { title: 'Daily Audit · 2026-12-10 09:00', cwd: '/projects/ops' })
    const olderHist = summary('hist-older', { title: 'Daily Audit · 2026-11-01 09:00', cwd: '/projects/ops' })
    const future = summary('future-2', { title: 'Daily Audit · 2026-12-16 09:00', cwd: '/projects/ops' })
    const other = summary('plain-1', { title: 'Manual chat', cwd: '/projects/ops' })
    const wsOpsExpanded = workspace('ws-ops', '/projects/ops', ['hist-1', 'hist-older', 'future-2', 'plain-1'], 'Ops')
    const list = listOf([hist, olderHist, future, other])

    expect(findSessionScheduleContext(hist, hist.cwd, scheduleIndex)).toEqual({
      scheduleId: 'sched-daily',
      scheduleTitle: 'Daily Audit',
      sourceCwd: '/projects/ops',
    })

    const rules = [{
      id: 'rule-daily',
      target: { workspacePath: '/projects/app' },
      scheduleId: 'sched-daily',
      scheduleTitle: 'Daily Audit',
    }]
    const projected = projectDisplayWorkspaces([wsOpsExpanded, wsApp], list, { rules }, undefined, scheduleIndex)
    expect(projected.assignments.has(sid('hist-1'))).toBe(true)
    expect(projected.assignments.has(sid('hist-older'))).toBe(true)
    expect(projected.assignments.has(sid('future-2'))).toBe(true)
    expect(projected.assignments.has(sid('plain-1'))).toBe(false)

    // Still matches historical & future sessions via scheduleTitle even if the schedule task is later absent.
    const withoutCatalog = projectDisplayWorkspaces([wsOpsExpanded, wsApp], list, { rules })
    expect(withoutCatalog.assignments.has(sid('hist-older'))).toBe(true)
    expect(withoutCatalog.assignments.has(sid('future-2'))).toBe(true)
  })

  it('honors precedence and explicit null restoration over rules and Host config', () => {
    const s1 = summary('hist-1', { title: 'Daily Audit · 2026-12-10 09:00', cwd: '/projects/ops' })
    const list = listOf([s1])
    const hostConfig = {
      rules: [{ id: 'host-cwd', target: { workspaceTitle: 'App' }, sourceCwd: '/projects/ops' }],
    }

    // Host config groups hist-1 into App.
    const fromHost = projectDisplayWorkspaces(workspaces, list, {}, hostConfig)
    expect(fromHost.assignments.get(sid('hist-1'))?.source).toBe('config-rule')

    // Restoring needs an explicit null pin because the Host rule would otherwise still match.
    expect(resolveRestoreMode(sid('hist-1'), workspaces, list, {}, hostConfig)).toBe('pin-original')

    // Explicit local null restores hist-1 back to Ops without changing Host config.
    const restored = projectDisplayWorkspaces(workspaces, list, { sessions: { 'hist-1': null } }, hostConfig)
    expect(restored.assignments.size).toBe(0)
    expect(restored.workspaces.find(w => w.workspaceId === wid('ws-ops'))?.sessionIds).toContain(sid('hist-1'))

    // Never moves blank sessions or disabled rules or rules without matchers.
    const blank = summary('blank-1', { blank: true, cwd: '/projects/ops' })
    expect(ruleMatchesSession({ id: 'disabled', target: { workspaceId: 'ws-app' }, sourceCwd: '/projects/ops', enabled: false }, s1, s1.cwd)).toBe(false)
    expect(ruleMatchesSession({ id: 'empty', target: { workspaceId: 'ws-app' } }, s1, s1.cwd)).toBe(false)
    const blankProjected = projectDisplayWorkspaces(
      [workspace('ws-ops', '/projects/ops', ['blank-1'], 'Ops'), wsApp],
      listOf([blank]),
      { sessions: { 'blank-1': { workspaceId: 'ws-app' } } },
    )
    expect(blankProjected.assignments.size).toBe(0)
  })
})

describe('display-grouping JSON import/export and store persistence', () => {
  it('validates imported JSON strictly and supports merge and replace', () => {
    expect(parseDisplayGroupingJson('{bad')).toEqual({ ok: false, error: 'invalidJson' })
    expect(parseDisplayGroupingJson('[]')).toEqual({ ok: false, error: 'invalidRoot' })
    expect(parseDisplayGroupingJson('{"sessions": {"s1": {}}}')).toEqual({ ok: false, error: 'invalidSessions' })
    expect(parseDisplayGroupingJson('{"rules": [{"id": "r1", "target": {"workspaceId": "w1"}}]}')).toEqual({ ok: false, error: 'invalidRules' })
    expect(parseDisplayGroupingJson('{"rules": [{"id": "r1", "target": {"workspaceId": "w1"}, "sourceCwd": "/a"}, {"id": "r1", "target": {"workspaceId": "w2"}, "sourceCwd": "/b"}]}'))
      .toEqual({ ok: false, error: 'invalidRules' })

    const parsed = parseDisplayGroupingJson(JSON.stringify({
      sessions: { 's-1': { workspacePath: '/projects/app' }, 's-2': null },
      rules: [{ id: 'r-1', target: { workspacePath: '/projects/app' }, scheduleTitle: 'Daily Audit' }],
    }))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const merged = mergeDisplayGrouping(
      { sessions: { 's-0': { workspaceId: 'ws-a' } }, rules: [{ id: 'r-0', target: { workspaceId: 'ws-a' }, titlePrefix: 'Ops:' }] },
      parsed.value,
      'merge',
    )
    expect(Object.keys(merged.sessions)).toEqual(['s-0', 's-1', 's-2'])
    expect(merged.rules.map(r => r.id)).toEqual(['r-0', 'r-1'])
    expect(parseDisplayGroupingJson(serializeDisplayGroupingJson(merged))).toEqual({ ok: true, value: merged })
  })

  it('persists reversible display-grouping mutations in WorkspaceViewStore', () => {
    const store = createWorkspaceViewStore().create()
    store.actions.setSessionDisplayGroup('s-1', { workspacePath: '/projects/app' })
    store.actions.upsertDisplayGroupRule({ id: 'r-1', target: { workspacePath: '/projects/app' }, sourceCwd: '/projects/ops' })
    store.actions.toggleDisplayGroupRule('r-1', false)
    expect(store.getSnapshot().displayGrouping?.rules?.[0]?.enabled).toBe(false)

    // Rehydrates cleanly across reloads.
    const reloaded = createWorkspaceViewStore().create()
    expect(reloaded.getSnapshot().displayGrouping).toEqual({
      sessions: { 's-1': { workspacePath: '/projects/app' } },
      rules: [{ id: 'r-1', target: { workspacePath: '/projects/app' }, sourceCwd: '/projects/ops', enabled: false }],
    })

    reloaded.actions.clearSessionDisplayGroup('s-1')
    reloaded.actions.removeDisplayGroupRule('r-1')
    expect(reloaded.getSnapshot().displayGrouping).toEqual({ sessions: {}, rules: [] })

    reloaded.actions.importDisplayGrouping({ sessions: { 's-2': { workspaceTitle: 'App' } }, rules: [] }, 'replace')
    reloaded.actions.resetDisplayGrouping()
    expect(reloaded.getSnapshot().displayGrouping).toEqual({ sessions: {}, rules: [] })
  })
})

describe('observeScheduleSessionIndex', () => {
  it('stays empty without remote.schedule and indexes catalog + new-target history when present', async () => {
    const bareCtx = new Context()
    onTestFinished(() => bareCtx.fiber.dispose())
    const bare = observeScheduleSessionIndex(bareCtx)
    expect(bare.getSnapshot().tasks).toEqual([])

    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const remote = new TestRemote(ctx)
    new StaticRemoteAccess(ctx)
    const catalogEntry: ScheduleCatalogEntry = {
      id: scid('sched-1'),
      kind: 'cron',
      title: 'Nightly Check',
      prompt: 'check',
      expression: '0 2 * * *',
      timeZone: 'UTC',
      scheduledAt: '2026-12-16T02:00:00.000Z',
      target: { kind: 'new', create: { cwd: '/projects/ops' } },
      involvedSessionIds: [],
      status: 'active',
    }
    const catalog = vi.fn(async () => ({ ok: true as const, value: [catalogEntry] }))
    const history = vi.fn(async () => ({
      ok: true as const,
      value: {
        id: scid('sched-1'),
        records: [{
          scheduledAt: '2026-12-15T02:00:00.000Z',
          deliveredAt: '2026-12-15T02:00:01.000Z',
          messageId: 'm-1' as never,
          targetSessionId: sid('hist-delivery-1'),
        }],
        earlierRecordsUnavailable: false,
        earlierRecordsPruned: false,
        retention: { days: 30, records: 100 },
      },
    }))
    ctx.provide('remote.schedule', { catalog, history } as never)

    const source = observeScheduleSessionIndex(ctx)
    await vi.waitFor(() => {
      expect(source.getSnapshot().bySessionId.has(sid('hist-delivery-1'))).toBe(true)
    })
    expect(source.getSnapshot().byId.get('sched-1')?.title).toBe('Nightly Check')
    remote.emit('schedule/changed', [])
    await vi.waitFor(() => {
      expect(catalog).toHaveBeenCalledTimes(2)
    })
  })
})
