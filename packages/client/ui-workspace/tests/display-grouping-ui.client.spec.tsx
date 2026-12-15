// @vitest-environment jsdom
/**
 * UI tests for cross-Workspace display grouping:
 * - explicit actual cwd visibility on display-grouped rows, hover cards, and search results;
 * - View Options dialog for adding/toggling/removing rules, importing/exporting JSON, and resetting;
 * - Session context menu choices for single-session move, schedule rule, cwd rule, and restore.
 */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { MenuRegistry } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/registry.ts'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate, responsiveHooks, themeHooks,
} from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { WorkspaceActionRequest, WorkspaceBrowserProps } from '../src/client/contract/slots.ts'
import { EMPTY_SCHEDULE_SESSION_INDEX, targetForWorkspace } from '../src/client/display-grouping.ts'
import { en, zh } from '../src/client/locales.ts'
import { WorkspaceBrowser } from '../src/client/rows/WorkspaceBrowser.tsx'
import { registerSessionMenus } from '../src/client/session-actions/context-menus.tsx'
import { createWorkspaceShortcutControls } from '../src/client/shortcuts.ts'
import { createWorkspaceViewStore } from '../src/client/stores.ts'
import { renderMenuButton } from './menu-button.tsx'
import { provideSessionStatus } from './session-status.client.ts'

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })
const t: WorkspaceBrowserProps['t'] = makeTranslate(zh, commonZh)

const sid = (id: string) => brandString<SessionId>(id)
const wid = (id: string) => brandString<WorkspaceId>(id)

const summary = (id: string, updatedAt: number, overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id: sid(id),
  title: overrides.title ?? id,
  displayTitle: overrides.displayTitle ?? id,
  running: false,
  blank: false,
  updatedAt,
  retainedBy: {},
  ...overrides,
})

const sessionState = (items: readonly SessionSummary[]): SessionListState => ({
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

const workspaceState = (items: readonly WorkspaceView[]): WorkspaceSnapshot => ({
  items,
  archivedSessionIds: [],
  pinnedSessionIds: [],
  state: 'idle',
  phase: 'ready',
  error: null,
})

function hook<T>(snapshot: T) {
  return function select<S>(selector: (state: T) => S): S { return selector(snapshot) }
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  cleanup()
})

function mountBrowser(overrides: Partial<WorkspaceBrowserProps> = {}) {
  const controls = createWorkspaceShortcutControls()
  const request = createSnapshotStore<WorkspaceActionRequest | null>(null)
  const dialogOpen = createSnapshotStore<boolean>(false)
  const store = createWorkspaceViewStore().create()
  const copyDisplayGroupingJson = vi.fn(async () => {})
  const props: WorkspaceBrowserProps = {
    useWorkspaceActionRequest: bindSnapshotSelector(request),
    settleWorkspaceAction: () => { request.set(null) },
    useDisplayGroupingConfig: selector => selector(undefined),
    assignSessionDisplayGroup: vi.fn(),
    useScheduleSessionIndex: selector => selector(EMPTY_SCHEDULE_SESSION_INDEX),
    useDisplayGroupingDialogOpen: bindSnapshotSelector(dialogOpen),
    openDisplayGroupingDialog: () => { dialogOpen.set(true) },
    closeDisplayGroupingDialog: () => { dialogOpen.set(false) },
    copyDisplayGroupingJson,
    useContextMenuOpener: selector => selector(null),
    useShortcuts: select => select([]),
    useWorkspaceShortcuts: bindSnapshotSelector(controls.state),
    requestSearch: controls.search,
    requestAddWorkspace: controls.add,
    closeAddWorkspace: controls.closeAdd,
    setDirectoryBusy: controls.directoryBusy,
    requestSessionRename: controls.rename,
    wide: true,
    expandSidebar: vi.fn(),
    useSessions: hook(sessionState([])),
    useSessionStatus: hook<SessionStatusSnapshot>(new Map()),
    useSessionRetainInfo: () => undefined,
    usePanelInfo,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks(), ...themeHooks(),
    useResource,
    useWorkspaces: hook(workspaceState([])),
    ...allowAllAccess,
    useStore: bindSnapshotSelector(store),
    actions: store.actions,
    startSession: vi.fn(),
    open: vi.fn(),
    searchSessions: vi.fn(async () => ({ items: [], hasMore: false })),
    searchResultLimit: 20,
    useSectionScroller: () => ({ bindScrollerRef: () => {} }),
    notifyArchivedNotOpenable: vi.fn(),
    renameWorkspace: vi.fn(async () => {}),
    deleteWorkspace: vi.fn(async () => {}),
    unarchiveSession: vi.fn(async () => {}),
    insertWorkspaceBefore: vi.fn(async () => {}),
    createWorkspace: vi.fn(async () => workspace('created', '/projects/created', [])),
    useDirectoryFlow: bindSnapshotSelector({ getSnapshot: () => true, subscribe: () => () => {} }),
    useHostInfo: selector => selector({ home: undefined, isLoopback: true }),
    renderSlot: () => null,
    renderFactorySlot: renderMenuButton,
    t,
    ...overrides,
  }
  const view = render(<WorkspaceBrowser {...props} />)
  return { view, props, store, dialogOpen, copyDisplayGroupingJson }
}

describe('WorkspaceBrowser cross-workspace display grouping UI', () => {
  it('refreshes task fields on selection and clears the task filters on deselection', () => {
    const tasks = [
      { scheduleId: 'a', title: 'Audit', createCwd: '/ops', sessionIds: new Set<SessionId>() },
      { scheduleId: 'b', title: 'Build', createCwd: '/build', sessionIds: new Set<SessionId>() },
    ]
    const b = mountBrowser({
      useWorkspaces: hook(workspaceState([workspace('app', '/app', [])])),
      useScheduleSessionIndex: hook({
        ...EMPTY_SCHEDULE_SESSION_INDEX, tasks, byId: new Map(tasks.map(task => [task.scheduleId, task])),
      }),
    })
    act(() => { b.dialogOpen.set(true) })
    const select = screen.getByLabelText(zh['displayGroup.field.scheduleTask'])
    const cwd = screen.getByLabelText(zh['displayGroup.field.sourceCwd'])
    const title = screen.getByLabelText(zh['displayGroup.field.scheduleTitle'])
    fireEvent.change(select, { target: { value: 'a' } })
    expect(cwd).toHaveProperty('value', '/ops')
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.change(select, { target: { value: 'b' } })
    expect(cwd).toHaveProperty('value', '/build')
    expect(title).toHaveProperty('value', 'Build')
    expect(screen.getByRole('checkbox')).toHaveProperty('checked', false)
    fireEvent.change(select, { target: { value: '' } })
    expect(title).toHaveProperty('value', '')
    expect(cwd).toHaveProperty('value', '')
    expect(screen.getByRole('button', { name: '添加规则' })).toHaveProperty('disabled', true)
  })

  it('previews files and protects saved groups against unrelated or empty replacement documents', async () => {
    const b = mountBrowser()
    act(() => {
      b.store.actions.setSessionDisplayGroup('existing', { workspaceId: 'app' })
      b.dialogOpen.set(true)
    })
    const before = b.store.getSnapshot().displayGrouping
    const textarea = screen.getByLabelText('本地映射 JSON')
    for (const value of ['{}', '{"other":true}', '{"sessions":{},"ruless":[]}', '{"rules":[]}']) {
      fireEvent.change(textarea, { target: { value } })
      fireEvent.click(screen.getByRole('button', { name: '替换导入' }))
      expect(screen.getByRole('alert')).toBeTruthy()
      expect(b.store.getSnapshot().displayGrouping).toBe(before)
    }
    const text = JSON.stringify({ sessions: { added: { workspaceId: 'ops' } } })
    const file = screen.getByLabelText(zh['displayGroup.dialog.importFile'])
    await act(async () => { fireEvent.change(file, { target: { files: [{ text: async () => text }] } }) })
    expect(textarea).toHaveProperty('value', text)
    expect(b.store.getSnapshot().displayGrouping).toBe(before)
    fireEvent.click(screen.getByRole('button', { name: '合并导入' }))
    expect(Object.keys(b.store.getSnapshot().displayGrouping?.sessions ?? {})).toEqual(['existing', 'added'])
  })

  it('displays regrouped sessions under the target workspace with explicit actual cwd and supports reversible undo', () => {
    const wsOps = workspace('ws-ops', '/projects/ops', ['cron-old'], 'Ops')
    const wsApp = workspace('ws-app', '/projects/app', ['app-main'], 'App')
    const sessions = sessionState([
      summary('cron-old', 2000, { title: 'Daily Audit · 2026-12-10 09:00', cwd: '/projects/ops' }),
      summary('app-main', 1000, { title: 'Main App', cwd: '/projects/app' }),
    ])
    const b = mountBrowser({
      useWorkspaces: hook(workspaceState([wsOps, wsApp])),
      useSessions: hook(sessions),
    })
    act(() => {
      b.store.actions.setGroupExpanded(wid('ws-ops'), true)
      b.store.actions.setGroupExpanded(wid('ws-app'), true)
      b.store.actions.setSessionDisplayGroup('cron-old', targetForWorkspace(wsApp))
    })

    // Regrouped row lives under App and renders its actual cwd visibly on the row.
    const movedRow = b.view.container.querySelector('[data-row-key="session:cron-old"]') as HTMLElement
    expect(movedRow).toBeTruthy()
    expect(within(movedRow).getByText('cwd: /projects/ops')).toBeTruthy()
    expect(movedRow.querySelector('[data-actual-cwd="/projects/ops"]')).toBeTruthy()

    // Normal ungrouped session keeps single-line presentation without an actual-cwd badge.
    const normalRow = b.view.container.querySelector('[data-row-key="session:app-main"]') as HTMLElement
    expect(normalRow.querySelector('[data-actual-cwd]')).toBeNull()

    // Reversible: clearing the local override moves it right back and removes the cross-workspace badge.
    act(() => {
      b.store.actions.clearSessionDisplayGroup('cron-old')
    })
    const restoredRow = b.view.container.querySelector('[data-row-key="session:cron-old"]') as HTMLElement
    expect(restoredRow.querySelector('[data-actual-cwd]')).toBeNull()
  })

  it('adds rules and imports local JSON mappings via the View Options dialog for past and future sessions', () => {
    const wsOps = workspace('ws-ops', '/projects/ops', ['cron-past'], 'Ops')
    const wsApp = workspace('ws-app', '/projects/app', [], 'App')
    const b = mountBrowser({
      useWorkspaces: hook(workspaceState([wsOps, wsApp])),
      useSessions: hook(sessionState([
        summary('cron-past', 1000, { title: 'Daily Audit · 2026-12-14 09:00', cwd: '/projects/ops' }),
      ])),
    })
    act(() => {
      b.store.actions.setGroupExpanded(wid('ws-ops'), true)
      b.store.actions.setGroupExpanded(wid('ws-app'), true)
    })

    // Open Display Grouping dialog from View Options menu.
    fireEvent.click(screen.getByRole('button', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '显示归组与规则…' }))
    expect(screen.getByRole('dialog')).toBeTruthy()

    // Invalid JSON shows inline error.
    const textarea = screen.getByLabelText('本地映射 JSON')
    fireEvent.change(textarea, { target: { value: '{broken' } })
    fireEvent.click(screen.getByRole('button', { name: '合并导入' }))
    expect(screen.getByRole('alert').textContent).toContain('JSON')

    // Import valid schedule rule JSON -> groups historical session immediately.
    const imported = JSON.stringify({
      sessions: {},
      rules: [{
        id: 'import-daily',
        target: { workspacePath: '/projects/app' },
        scheduleTitle: 'Daily Audit',
        sourceCwd: '/projects/ops',
      }],
    })
    fireEvent.change(textarea, { target: { value: imported } })
    fireEvent.click(screen.getByRole('button', { name: '替换导入' }))
    expect(b.store.getSnapshot().displayGrouping?.rules).toHaveLength(1)

    // Future scheduled session arrives later and is grouped automatically with explicit actual cwd.
    const wsOpsWithFuture = workspace('ws-ops', '/projects/ops', ['cron-past', 'cron-future'], 'Ops')
    b.props.useWorkspaces = hook(workspaceState([wsOpsWithFuture, wsApp]))
    b.props.useSessions = hook(sessionState([
      summary('cron-past', 1000, { title: 'Daily Audit · 2026-12-14 09:00', cwd: '/projects/ops' }),
      summary('cron-future', 2000, { title: 'Daily Audit · 2026-12-16 09:00', cwd: '/projects/ops' }),
    ]))
    b.view.rerender(<WorkspaceBrowser {...b.props} />)
    const futureRow = b.view.container.querySelector('[data-row-key="session:cron-future"]') as HTMLElement
    expect(futureRow.querySelector('[data-actual-cwd="/projects/ops"]')).toBeTruthy()

    // One-click reset clears all local grouping.
    fireEvent.click(screen.getByRole('button', { name: '清空全部本地归组' }))
    expect(b.store.getSnapshot().displayGrouping).toEqual({ sessions: {}, rules: [] })
  })
})

describe('session context menu display-grouping choices', () => {
  it('offers target workspaces, schedule rule, cwd rule, and restore action in the session menu', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const registry = new MenuRegistry(vi.fn())
    onTestFinished(() => { registry.dispose() })
    ctx.provide('contextMenus', { register: registry.register.bind(registry) } as never)
    const locale = new LocaleRuntime(ctx)
    ctx.provide('locale', locale)
    locale.register('workspace', { en, zh })
    locale.setLocale('en')

    const wsOps = workspace('ws-ops', '/projects/ops', ['cron-1'], 'Ops')
    const wsApp = workspace('ws-app', '/projects/app', [], 'App')
    const wsStore = createSnapshotStore<WorkspaceSnapshot>(workspaceState([wsOps, wsApp]))
    const sessStore = createSnapshotStore<SessionListState>(sessionState([
      summary('cron-1', 1000, { title: 'Daily Audit · 2026-12-15 09:00', cwd: '/projects/ops' }),
    ]))
    const localStore = createSnapshotStore<{ sessions?: Record<string, { workspaceId?: string } | null> }>({})
    ctx.provide('workspaces', { list: wsStore } as never)
    ctx.provide('sessions', { list: sessStore } as never)
    provideSessionStatus(ctx)
    ctx.provide('remoteAccess', { source: () => createSnapshotStore(true) } as never)

    const assignSession = vi.fn()
    const restoreSession = vi.fn()
    const assignScheduleRule = vi.fn()
    const assignCwdRule = vi.fn()
    const openManager = vi.fn()

    const fiber = ctx.plugin({
      apply: (plugin: Context) => {
        registerSessionMenus(plugin, {
          pinSession: vi.fn(), unpinSession: vi.fn(), archiveSession: vi.fn(), unarchiveSession: vi.fn(),
          forkSession: vi.fn(), requestSessionRename: vi.fn(),
          copySessionId: vi.fn(async () => {}), markSession: vi.fn(),
          displayGrouping: {
            sources: [localStore],
            localConfig: () => localStore.getSnapshot(),
            hostConfig: () => undefined,
            scheduleIndex: () => EMPTY_SCHEDULE_SESSION_INDEX,
            assignSession,
            restoreSession,
            assignScheduleRule,
            assignCwdRule,
            openManager,
          },
        })
      },
    })
    await fiber.await()

    const target = { kind: 'session' as const, value: { sessionId: sid('cron-1'), displayTitle: 'Daily Audit · 2026-12-15 09:00' } }
    const menu = registry.resolve(target)
    onTestFinished(() => { menu.dispose() })
    const groupItem = menu.source.getSnapshot().find(item => item.id === 'session.display-group/group')
    expect(groupItem?.label).toBe('Display in workspace')
    expect(groupItem?.children?.map(child => child.id)).toEqual([
      'session.display-group/group/workspace-ws-app',
      'session.display-group/group/rule-schedule',
      'session.display-group/group/rule-cwd',
      'session.display-group/group/manage',
    ])

    // Select single-session move, schedule rule, cwd rule, and manager.
    registry.resolve(target).select('session.display-group/group/workspace-ws-app')
    expect(assignSession).toHaveBeenCalledWith(sid('cron-1'), wsApp)

    registry.resolve(target).select('session.display-group/group/rule-schedule/workspace-ws-app')
    expect(assignScheduleRule).toHaveBeenCalledWith({ scheduleTitle: 'Daily Audit', sourceCwd: '/projects/ops' }, wsApp)

    registry.resolve(target).select('session.display-group/group/rule-cwd/workspace-ws-app')
    expect(assignCwdRule).toHaveBeenCalledWith('/projects/ops', wsApp)

    registry.resolve(target).select('session.display-group/group/manage')
    expect(openManager).toHaveBeenCalledOnce()

    // Once assigned, Restore original workspace appears and invokes restoreSession.
    localStore.set({ sessions: { 'cron-1': { workspaceId: 'ws-app' } } })
    const updatedGroup = menu.source.getSnapshot().find(item => item.id === 'session.display-group/group')
    expect(updatedGroup?.children?.[0]?.id).toBe('session.display-group/group/restore')
    registry.resolve(target).select('session.display-group/group/restore')
    expect(restoreSession).toHaveBeenCalledWith(sid('cron-1'))
  })
})
