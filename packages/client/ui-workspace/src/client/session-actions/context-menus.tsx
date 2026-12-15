/** Structured Session actions over the workspace owner's existing callbacks. */
import type { Context } from '@deepseek-ai/cordis'
import type { RemoteEndpoint } from '@deepseek-ai/dsh-api-remote-access/client'
import { selectSessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { MenuAction, MenuContribution, ContextMenuTargetMap } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type {
  ArchiveSessionInjected, DisplayGroupSessionActions, ForkSessionInjected,
  PinSessionInjected, RenameSessionInjected, SessionIdInjected,
} from '../contract/slots.ts'
import {
  findSessionScheduleContext, normalizeDisplayGrouping, normalizeDisplayPath, projectDisplayWorkspaces,
} from '../display-grouping.ts'
import { workspaceLabel } from '../tree.ts'

type Actions = Omit<PinSessionInjected & ArchiveSessionInjected, 'hooks'>
  & ForkSessionInjected & RenameSessionInjected & SessionIdInjected
  & {
    readonly markSession: (sessionId: SessionId, unread: boolean) => void
    readonly displayGrouping?: DisplayGroupSessionActions
  }

/**
 * Register built-in actions while retaining the legacy Slot for external components.
 * @param ctx - workspace plugin context owning menus, access, membership, and locale.
 * @param actions - shared row and dialog callbacks; execution always uses the captured Session.
 */
export function registerSessionMenus(ctx: Context, actions: Actions): void {
  const t = ctx.locale.bind('workspace')
  const register = (
    id: string,
    order: number,
    endpoints: readonly RemoteEndpoint[],
    resolve: MenuContribution<'session'>['resolve'],
    sources: readonly ObservableSnapshot<unknown>[] = [],
  ): void => {
    ctx.effect(() => ctx.contextMenus.register({
      id: `session.${id}`, target: 'session', order,
      observe: ({ sessionId }) => [
        ctx.workspaces.list, ctx.locale, ...sources,
        ...endpoints.map(action => ctx.remoteAccess.source('session', sessionId, action)),
      ],
      resolve,
    }), `ui-workspace: ${id} menu`)
  }
  const allowed = (target: ContextMenuTargetMap['session'], action: RemoteEndpoint): boolean =>
    ctx.remoteAccess.source('session', target.sessionId, action).getSnapshot()
  const archived = (target: ContextMenuTargetMap['session']): boolean =>
    ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(target.sessionId)
  register('pin', 100, ['workspace/pinSession', 'workspace/unpinSession'], (target) => {
    const pinned = ctx.workspaces.list.getSnapshot().pinnedSessionIds.includes(target.sessionId)
    if (archived(target) || !allowed(target, pinned ? 'workspace/unpinSession' : 'workspace/pinSession')) return []
    return [{
      id: 'pin', label: t(pinned ? 'menu.unpinSession' : 'menu.pinSession'), icon: { key: pinned ? 'workspace.unpin' : 'workspace.pin' },
      run: () => { (pinned ? actions.unpinSession : actions.pinSession)(target.sessionId) },
    }]
  })
  register('rename', 200, ['session/rename'], target => allowed(target, 'session/rename') ? [{
    id: 'rename', label: t('rename'), icon: { key: 'workspace.rename' }, commandId: 'session.rename' as ShortcutCommandId,
    run: () => { actions.requestSessionRename(target.sessionId, target.displayTitle) },
  }] : [])
  register('read-state', 250, ['sessionStatus/mark'], (target) => {
    // Archived rows hide reminders and read as read, so they offer no reading mark.
    if (archived(target) || !allowed(target, 'sessionStatus/mark')) return []
    const status = ctx.uiSession.sessionStatus
    const unread = status.getSnapshot().get(target.sessionId)?.completionUnread === true
    return [{
      id: 'mark', label: t(unread ? 'menu.markRead' : 'menu.markUnread'),
      icon: { key: unread ? 'workspace.markRead' : 'workspace.markUnread' },
      commandId: 'session.toggleRead' as ShortcutCommandId, disabled: !status.readingReady.getSnapshot(),
      run: () => { actions.markSession(target.sessionId, !unread) },
    }]
  }, [ctx.uiSession.sessionStatus, ctx.uiSession.sessionStatus.readingReady])
  register('fork', 300, ['session/fork'], target => allowed(target, 'session/fork') ? [{
    id: 'fork', label: t('menu.fork'), icon: { key: 'workspace.fork' }, commandId: 'session.fork' as ShortcutCommandId,
    run: () => { actions.forkSession(target.sessionId) },
  }] : [])
  const displayGrouping = actions.displayGrouping
  if (displayGrouping !== undefined) {
    register('display-group', 350, [], (target) => {
      const workspaceItems = ctx.workspaces.list.getSnapshot().items
      const sessionList = ctx.sessions.list.getSnapshot()
      const summary = sessionList.byId[target.sessionId]
      const local = normalizeDisplayGrouping(displayGrouping.localConfig())
      const host = displayGrouping.hostConfig()
      const scheduleIndex = displayGrouping.scheduleIndex()
      const hasLocalOverride = Object.hasOwn(local.sessions, target.sessionId)
      if (workspaceItems.length === 0 && !hasLocalOverride) return []
      const defaultName = t('workspace.defaultName')
      const displayName = (title: string): string => workspaceDisplayTitle(title, defaultName)
      const projected = projectDisplayWorkspaces(workspaceItems, sessionList, local, host, scheduleIndex)
      const assignment = projected.assignments.get(target.sessionId)
      const originalWorkspaceId = workspaceItems.find(ws => ws.sessionIds.includes(target.sessionId))?.workspaceId
      const currentDisplayWorkspaceId = assignment?.targetWorkspaceId ?? originalWorkspaceId
      const targetWorkspaces = workspaceItems.filter(ws => ws.workspaceId !== currentDisplayWorkspaceId)
      const actualCwd = selectSessionDirectory(sessionList, target.sessionId)
      const scheduleContext = summary === undefined
        ? undefined
        : findSessionScheduleContext(summary, actualCwd, scheduleIndex)
      const cwdTargetWorkspaces = actualCwd === undefined
        ? []
        : workspaceItems.filter(ws => normalizeDisplayPath(ws.path) !== normalizeDisplayPath(actualCwd))
      const children: MenuAction[] = []
      const showRestore = assignment !== undefined || hasLocalOverride
      if (showRestore) {
        children.push({
          id: 'restore',
          label: t('menu.displayGroup.restore'),
          icon: { key: 'workspace.restoreGroup' },
          run: () => { displayGrouping.restoreSession(target.sessionId) },
        })
      }
      targetWorkspaces.forEach((workspace, index) => {
        children.push({
          id: `workspace-${workspace.workspaceId}`,
          label: displayName(workspace.title),
          icon: { key: 'workspace.folder' },
          ...(index === 0 && showRestore ? { separatorBefore: true } : {}),
          run: () => { displayGrouping.assignSession(target.sessionId, workspace) },
        })
      })
      let ruleSectionStarted = false
      if (scheduleContext !== undefined && workspaceItems.length > 0) {
        ruleSectionStarted = true
        children.push({
          id: 'rule-schedule',
          label: t('menu.displayGroup.ruleSchedule', { title: scheduleContext.scheduleTitle }),
          icon: { key: 'workspace.scheduleRule' },
          separatorBefore: children.length > 0,
          children: workspaceItems.map(workspace => ({
            id: `workspace-${workspace.workspaceId}`,
            label: displayName(workspace.title),
            icon: { key: 'workspace.folder' },
            run: () => { displayGrouping.assignScheduleRule(scheduleContext, workspace) },
          })),
        })
      }
      if (actualCwd !== undefined && cwdTargetWorkspaces.length > 0) {
        children.push({
          id: 'rule-cwd',
          label: t('menu.displayGroup.ruleCwd', { cwd: workspaceLabel(actualCwd) || actualCwd }),
          icon: { key: 'workspace.folder' },
          separatorBefore: !ruleSectionStarted && children.length > 0,
          children: cwdTargetWorkspaces.map(workspace => ({
            id: `workspace-${workspace.workspaceId}`,
            label: displayName(workspace.title),
            icon: { key: 'workspace.folder' },
            run: () => { displayGrouping.assignCwdRule(actualCwd, workspace) },
          })),
        })
      }
      if (children.length === 0) return []
      children.push({
        id: 'manage',
        label: t('menu.displayGroup.manage'),
        icon: { key: 'workspace.displayGroup' },
        separatorBefore: true,
        run: () => { displayGrouping.openManager() },
      })
      return [{
        id: 'group',
        label: t('menu.displayGroup'),
        icon: { key: 'workspace.displayGroup' },
        children,
      }]
    }, [ctx.sessions.list, ...displayGrouping.sources])
  }
  const copyId = (sessionId: SessionId, separatorBefore: boolean): MenuAction => ({
    id: 'copy', label: t('menu.sessionId'), icon: { key: 'workspace.copy' }, separatorBefore,
    run: () => actions.copySessionId(sessionId),
  })
  register('id', 450, [], target => [copyId(target.sessionId, true)])
  ctx.effect(() => ctx.contextMenus.register({
    id: 'session.id', target: 'sessionHeader', order: 200, observe: () => [ctx.locale],
    resolve: ({ sessionId }) => [copyId(sessionId, false)],
  }), 'ui-workspace: header id menu')
  register('archive', 600, ['workspace/archiveSession', 'workspace/unarchiveSession'], (target) => {
    const restoring = archived(target)
    if (!allowed(target, restoring ? 'workspace/unarchiveSession' : 'workspace/archiveSession')) return []
    return [{
      id: 'archive', label: t(restoring ? 'menu.unarchiveSession' : 'menu.archiveSession'),
      icon: { key: restoring ? 'workspace.unarchive' : 'workspace.archive' }, separatorBefore: true, afterContent: true,
      ...restoring ? {} : { commandId: 'session.archive' as ShortcutCommandId },
      run: () => { (restoring ? actions.unarchiveSession : actions.archiveSession)(target.sessionId) },
    }]
  })
}
