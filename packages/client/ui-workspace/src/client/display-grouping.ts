/**
 * Pure display-only cross-Workspace Session grouping engine.
 *
 * Reassigns how Sessions are grouped in the Sidebar without mutating execution
 * cwd, Host Workspace membership, schedules, or Session logs. Supports
 * reversible per-Session overrides, rules for historical and future scheduled
 * or directory-scoped Sessions, Host-synced Config, and JSON import/export.
 */
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import { selectSessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DisplayGroupRule, DisplayGroupTarget, DisplayGroupingConfig } from '../types.ts'

/** Normalized empty display-grouping configuration. */
export interface NormalizedDisplayGrouping {
  readonly sessions: Readonly<Record<string, DisplayGroupTarget | null>>
  readonly rules: readonly DisplayGroupRule[]
}

/** Empty baseline when neither local overrides nor Host Config define mappings. */
export const EMPTY_DISPLAY_GROUPING: NormalizedDisplayGrouping = {
  sessions: {},
  rules: [],
}

/** Indexed facts from one Host scheduled task for matching historical and future Sessions. */
export interface ScheduleTaskMatchInfo {
  readonly scheduleId: string
  readonly title: string
  readonly createCwd?: string
  /** Only true for a task that creates a fresh Session on every run. Absent or false excludes folding. */
  readonly fresh?: boolean
  /** Distinct delivery destinations, newest first, followed by any undelivered fixed target. */
  readonly sessionIds: ReadonlySet<SessionId>
  /** Sessions with multiple saved deliveries of this task; omitted when none repeat. */
  readonly repeatedSessionIds?: ReadonlySet<SessionId>
}

/** Read-only schedule lookup built from the Host schedule catalog and delivery history. */
export interface ScheduleSessionIndex {
  readonly tasks: readonly ScheduleTaskMatchInfo[]
  readonly byId: ReadonlyMap<string, ScheduleTaskMatchInfo>
  readonly bySessionId: ReadonlyMap<SessionId, readonly ScheduleTaskMatchInfo[]>
}

/** Empty schedule index used when no schedule catalog is available. */
export const EMPTY_SCHEDULE_SESSION_INDEX: ScheduleSessionIndex = {
  tasks: [],
  byId: new Map(),
  bySessionId: new Map(),
}

/** Schedule context inferred for a Session row so menus can create reusable rules. */
export interface SessionScheduleContext {
  readonly scheduleId?: string
  readonly scheduleTitle: string
  readonly sourceCwd?: string
}

/** Origin of an active display-grouping assignment. */
export type DisplayGroupSource = 'local-session' | 'local-rule' | 'config-session' | 'config-rule'

/** Active cross-Workspace display assignment for one Session. */
export interface DisplayGroupAssignment {
  readonly targetWorkspaceId: WorkspaceId
  readonly originalWorkspaceId: WorkspaceId | undefined
  readonly originalWorkspaceLabel: string | undefined
  readonly source: DisplayGroupSource
  readonly ruleId?: string
}

/** Result of projecting Host Workspaces through display-only grouping. */
export interface DisplayWorkspaceProjection {
  readonly workspaces: readonly WorkspaceView[]
  readonly assignments: ReadonlyMap<SessionId, DisplayGroupAssignment>
}

/** Validation failure code for imported display-grouping JSON. */
export type DisplayGroupingParseErrorCode =
  | 'invalidJson'
  | 'invalidRoot'
  | 'invalidSessions'
  | 'invalidRules'

/** Result of parsing a local display-grouping JSON document. */
export type DisplayGroupingParseResult =
  | { readonly ok: true; readonly value: NormalizedDisplayGrouping }
  | { readonly ok: false; readonly error: DisplayGroupingParseErrorCode }

/** DSH `new`-target scheduled Session title suffix: `<title> · YYYY-MM-DD HH:mm`. */
const SCHEDULE_RUN_TITLE_PATTERN = /^(.+?) · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/

/**
 * Normalize a filesystem path for display-grouping comparison.
 * Windows drive and UNC paths compare case-insensitively with `/` separators;
 * POSIX paths keep case sensitivity and strip trailing slashes except `/`.
 * @param rawPath - raw directory path.
 * @returns normalized path string, or empty string for blank input.
 */
export function normalizeDisplayPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed === '') return ''
  const windowsDrive = /^[A-Za-z]:[/\\]?/.test(trimmed)
  const windowsUnc = trimmed.startsWith('\\\\')
  if (windowsDrive || windowsUnc) {
    const slashes = trimmed.replaceAll('\\', '/')
    const stripped = /^[A-Za-z]:\/+$/.test(slashes)
      ? `${slashes.slice(0, 2)}/`
      : slashes.replace(/\/+$/, '')
    return stripped.toLowerCase()
  }
  if (/^\/+$/.test(trimmed)) return '/'
  return trimmed.replace(/\/+$/, '')
}

/**
 * Check whether an actual Session working directory matches a rule's source path.
 * @param actualCwd - Session's real execution directory.
 * @param ruleCwd - rule's configured source directory.
 * @param includeSubdirs - whether subdirectories of `ruleCwd` also match.
 * @returns true when the actual directory matches.
 */
export function pathMatches(actualCwd: string, ruleCwd: string, includeSubdirs: boolean): boolean {
  const actual = normalizeDisplayPath(actualCwd)
  const rule = normalizeDisplayPath(ruleCwd)
  if (actual === '' || rule === '') return false
  if (actual === rule) return true
  if (!includeSubdirs) return false
  const prefix = rule.endsWith('/') ? rule : `${rule}/`
  return actual.startsWith(prefix)
}

/**
 * Extract the base task title from a `new`-target scheduled Session title (`<title> · YYYY-MM-DD HH:mm`).
 * @param title - stored Session title.
 * @returns base schedule title when the title follows the scheduled-run pattern, otherwise undefined.
 */
export function extractScheduleBaseTitle(title: string | undefined): string | undefined {
  if (title === undefined) return undefined
  const match = SCHEDULE_RUN_TITLE_PATTERN.exec(title.trim())
  const base = match?.[1]?.trim()
  return base !== undefined && base !== '' ? base : undefined
}

/**
 * Check whether a Session title belongs to a scheduled task with the given title.
 * Matches both `new_once` exact titles and `new` run titles (`<title> · ...`).
 * @param sessionTitle - stored Session title.
 * @param scheduleTitle - scheduled task title to match.
 * @returns true when the Session title matches the scheduled task title.
 */
export function matchesScheduleTitle(sessionTitle: string | undefined, scheduleTitle: string): boolean {
  const target = scheduleTitle.trim()
  const actual = sessionTitle?.trim() ?? ''
  if (target === '' || actual === '') return false
  return actual === target || actual.startsWith(`${target} · `)
}

/**
 * Build a schedule lookup index from Host catalog entries and optional delivery history Session ids.
 * @param entries - Host schedule catalog entries.
 * @param historyBySchedule - Newest-first destinations per delivery, including repeats. Omit for catalog-only links.
 * @returns immutable index for rule matching and menu rule creation.
 */
export function buildScheduleSessionIndex(
  entries: readonly Pick<ScheduleCatalogEntry, 'id' | 'title' | 'target' | 'lastDelivery'>[],
  historyBySchedule?: Readonly<Record<string, readonly SessionId[]>>,
): ScheduleSessionIndex {
  const tasks: ScheduleTaskMatchInfo[] = []
  const byId = new Map<string, ScheduleTaskMatchInfo>()
  const bySessionId = new Map<SessionId, ScheduleTaskMatchInfo[]>()
  for (const entry of entries) {
    const sessionIds = new Set<SessionId>()
    if (entry.lastDelivery !== undefined) sessionIds.add(entry.lastDelivery.targetSessionId)
    // The catalog receipt also heads the history. Count reuse only within history, across all pages.
    const seenInHistory = new Set<SessionId>()
    const repeatedSessionIds = new Set<SessionId>()
    for (const id of historyBySchedule?.[entry.id] ?? []) {
      if (seenInHistory.has(id)) repeatedSessionIds.add(id)
      seenInHistory.add(id)
      sessionIds.add(id)
    }
    if (entry.target.kind !== 'new') sessionIds.add(entry.target.sessionId)
    const createCwd = entry.target.kind === 'session' ? undefined : entry.target.create.cwd
    const info: ScheduleTaskMatchInfo = {
      scheduleId: entry.id,
      title: entry.title,
      ...(createCwd === undefined || createCwd.trim() === '' ? {} : { createCwd }),
      fresh: entry.target.kind === 'new',
      sessionIds,
      ...(repeatedSessionIds.size === 0 ? {} : { repeatedSessionIds }),
    }
    tasks.push(info)
    byId.set(entry.id, info)
    for (const sessionId of sessionIds) {
      const existing = bySessionId.get(sessionId)
      if (existing === undefined) bySessionId.set(sessionId, [info])
      else existing.push(info)
    }
  }
  return { tasks, byId, bySessionId }
}

/**
 * Infer schedule context for a Session so the menu can offer a rule for historical and future runs.
 * @param session - Session summary.
 * @param actualCwd - Session's actual working directory.
 * @param scheduleIndex - live Host schedule index, when available.
 * @returns schedule metadata for creating a rule, or undefined when the Session is not schedule-linked.
 */
export function findSessionScheduleContext(
  session: SessionSummary,
  actualCwd: string | undefined,
  scheduleIndex: ScheduleSessionIndex = EMPTY_SCHEDULE_SESSION_INDEX,
): SessionScheduleContext | undefined {
  const direct = scheduleIndex.bySessionId.get(session.id)?.[0]
  if (direct !== undefined) {
    return {
      scheduleId: direct.scheduleId,
      scheduleTitle: direct.title,
      ...(direct.createCwd !== undefined ? { sourceCwd: direct.createCwd } : actualCwd !== undefined ? { sourceCwd: actualCwd } : {}),
    }
  }
  for (const task of scheduleIndex.tasks) {
    if (!matchesScheduleTitle(session.title, task.title)) continue
    if (task.createCwd !== undefined && actualCwd !== undefined && !pathMatches(actualCwd, task.createCwd, false)) continue
    return {
      scheduleId: task.scheduleId,
      scheduleTitle: task.title,
      ...(task.createCwd !== undefined ? { sourceCwd: task.createCwd } : actualCwd !== undefined ? { sourceCwd: actualCwd } : {}),
    }
  }
  const inferredTitle = extractScheduleBaseTitle(session.title)
  if (inferredTitle === undefined) return undefined
  return {
    scheduleTitle: inferredTitle,
    ...(actualCwd === undefined ? {} : { sourceCwd: actualCwd }),
  }
}

/**
 * Check whether a target selector names at least one non-empty Workspace key.
 * @param target - candidate target selector.
 * @returns true when at least one selector field is non-empty.
 */
export function hasDisplayGroupTarget(target: DisplayGroupTarget | undefined): boolean {
  if (target === undefined) return false
  return nonEmpty(target.workspaceId) !== undefined
    || nonEmpty(target.workspacePath) !== undefined
    || nonEmpty(target.workspaceTitle) !== undefined
}

/**
 * Check whether a rule defines at least one non-empty matcher field.
 * @param rule - candidate display-grouping rule.
 * @returns true when at least one matcher criterion is non-empty.
 */
export function hasRuleMatcher(rule: DisplayGroupRule): boolean {
  return nonEmpty(rule.scheduleId) !== undefined
    || nonEmpty(rule.scheduleTitle) !== undefined
    || nonEmpty(rule.sourceCwd) !== undefined
    || nonEmpty(rule.titlePrefix) !== undefined
    || nonEmpty(rule.titleIncludes) !== undefined
}

/**
 * Resolve a target selector against the current registered Host Workspaces.
 * Prefers `workspaceId`, then normalized `workspacePath`, then exact `workspaceTitle`.
 * @param target - display target selector.
 * @param workspaces - registered Host Workspaces.
 * @returns matching Workspace, or undefined when no registered Workspace matches.
 */
export function resolveTargetWorkspace(
  target: DisplayGroupTarget,
  workspaces: readonly WorkspaceView[],
): WorkspaceView | undefined {
  const id = nonEmpty(target.workspaceId)
  if (id !== undefined) {
    const byId = workspaces.find(workspace => workspace.workspaceId === id)
    if (byId !== undefined) return byId
  }
  const path = nonEmpty(target.workspacePath)
  if (path !== undefined) {
    const normalized = normalizeDisplayPath(path)
    const byPath = workspaces.find(workspace => normalizeDisplayPath(workspace.path) === normalized)
    if (byPath !== undefined) return byPath
  }
  const title = nonEmpty(target.workspaceTitle)
  if (title !== undefined) {
    return workspaces.find(workspace => workspace.title === title)
  }
  return undefined
}

/**
 * Build a resilient target selector for a registered Workspace (carries both id and path).
 * @param workspace - target Workspace.
 * @returns selector that stays stable across Workspace re-registration at the same path.
 */
export function targetForWorkspace(workspace: Pick<WorkspaceView, 'workspaceId' | 'path'>): DisplayGroupTarget {
  return {
    workspaceId: workspace.workspaceId,
    workspacePath: workspace.path,
  }
}

/**
 * Normalize an optional DisplayGroupingConfig into concrete dictionaries and arrays.
 * @param config - optional display-grouping configuration.
 * @returns normalized configuration with defined `sessions` and `rules`.
 */
export function normalizeDisplayGrouping(config: DisplayGroupingConfig | undefined): NormalizedDisplayGrouping {
  if (config === undefined) return EMPTY_DISPLAY_GROUPING
  return {
    sessions: config.sessions ?? {},
    rules: config.rules ?? [],
  }
}

/**
 * Evaluate whether one rule matches a Session (historical or newly arrived).
 * All specified matcher fields must match; a disabled rule or a rule with no matchers never matches.
 * @param rule - display-grouping rule.
 * @param session - Session summary.
 * @param actualCwd - Session's actual working directory.
 * @param scheduleIndex - live Host schedule index, when available.
 * @returns true when the rule applies to the Session.
 */
export function ruleMatchesSession(
  rule: DisplayGroupRule,
  session: SessionSummary,
  actualCwd: string | undefined,
  scheduleIndex: ScheduleSessionIndex = EMPTY_SCHEDULE_SESSION_INDEX,
): boolean {
  if (rule.enabled === false) return false
  if (!hasRuleMatcher(rule)) return false

  const scheduleId = nonEmpty(rule.scheduleId)
  if (scheduleId !== undefined) {
    const task = scheduleIndex.byId.get(scheduleId)
    if (task === undefined) {
      // Without a live task entry, allow fallback only when `scheduleTitle` is also present.
      const fallbackTitle = nonEmpty(rule.scheduleTitle)
      if (fallbackTitle === undefined || !matchesScheduleTitle(session.title, fallbackTitle)) return false
    } else {
      const linkedDirectly = task.sessionIds.has(session.id)
      const linkedByTitle = matchesScheduleTitle(session.title, task.title)
        && (task.createCwd === undefined || actualCwd === undefined || pathMatches(actualCwd, task.createCwd, false))
      if (!linkedDirectly && !linkedByTitle) return false
    }
  }

  const scheduleTitle = nonEmpty(rule.scheduleTitle)
  if (scheduleTitle !== undefined) {
    const linkedTasks = scheduleIndex.bySessionId.get(session.id)
    const linkedByTaskTitle = linkedTasks?.some(task => task.title.trim() === scheduleTitle) === true
    if (!linkedByTaskTitle && !matchesScheduleTitle(session.title, scheduleTitle)) return false
  }

  const sourceCwd = nonEmpty(rule.sourceCwd)
  if (sourceCwd !== undefined) {
    if (actualCwd === undefined || !pathMatches(actualCwd, sourceCwd, rule.includeSubdirs === true)) return false
  }

  const titlePrefix = nonEmpty(rule.titlePrefix)
  if (titlePrefix !== undefined) {
    if (!(session.title ?? '').startsWith(titlePrefix)) return false
  }

  const titleIncludes = nonEmpty(rule.titleIncludes)
  if (titleIncludes !== undefined) {
    if (!(session.title ?? '').includes(titleIncludes)) return false
  }

  return true
}

interface ResolvedTarget {
  readonly targetWorkspaceId: WorkspaceId
  readonly source: DisplayGroupSource
  readonly ruleId?: string
}

/** Resolve effective display target for one Session, honoring precedence and explicit `null` restoration. */
function resolveSessionTarget(
  session: SessionSummary,
  actualCwd: string | undefined,
  workspaces: readonly WorkspaceView[],
  local: NormalizedDisplayGrouping,
  configured: NormalizedDisplayGrouping,
  scheduleIndex: ScheduleSessionIndex,
): ResolvedTarget | undefined {
  if (session.blank) return undefined
  if (Object.hasOwn(local.sessions, session.id)) {
    const override = local.sessions[session.id]
    if (override === null || override === undefined) return undefined
    const target = resolveTargetWorkspace(override, workspaces)
    if (target !== undefined) return { targetWorkspaceId: target.workspaceId, source: 'local-session' }
  }
  for (const rule of local.rules) {
    if (!ruleMatchesSession(rule, session, actualCwd, scheduleIndex)) continue
    const target = resolveTargetWorkspace(rule.target, workspaces)
    if (target !== undefined) return { targetWorkspaceId: target.workspaceId, source: 'local-rule', ruleId: rule.id }
  }
  if (Object.hasOwn(configured.sessions, session.id)) {
    const override = configured.sessions[session.id]
    if (override === null || override === undefined) return undefined
    const target = resolveTargetWorkspace(override, workspaces)
    if (target !== undefined) return { targetWorkspaceId: target.workspaceId, source: 'config-session' }
  }
  for (const rule of configured.rules) {
    if (!ruleMatchesSession(rule, session, actualCwd, scheduleIndex)) continue
    const target = resolveTargetWorkspace(rule.target, workspaces)
    if (target !== undefined) return { targetWorkspaceId: target.workspaceId, source: 'config-rule', ruleId: rule.id }
  }
  return undefined
}

/**
 * Project Host Workspaces into display-grouped Workspaces without mutating Host membership or Session cwd.
 * @param workspaces - authoritative Host Workspaces.
 * @param list - current Session list snapshot.
 * @param localConfig - browser-local persisted overrides and rules.
 * @param hostConfig - optional Host-synced Config overrides and rules.
 * @param scheduleIndex - live Host schedule index, when available.
 * @returns projected Workspaces for display and a map of cross-Workspace assignments.
 */
export function projectDisplayWorkspaces(
  workspaces: readonly WorkspaceView[],
  list: SessionListState,
  localConfig?: DisplayGroupingConfig,
  hostConfig?: DisplayGroupingConfig,
  scheduleIndex: ScheduleSessionIndex = EMPTY_SCHEDULE_SESSION_INDEX,
): DisplayWorkspaceProjection {
  const local = normalizeDisplayGrouping(localConfig)
  const configured = normalizeDisplayGrouping(hostConfig)
  const hasAnyMapping = Object.keys(local.sessions).length > 0
    || local.rules.length > 0
    || Object.keys(configured.sessions).length > 0
    || configured.rules.length > 0
  if (!hasAnyMapping || workspaces.length === 0) {
    return { workspaces, assignments: new Map() }
  }

  const originalBySession = new Map<SessionId, WorkspaceView>()
  for (const workspace of workspaces) {
    for (const sessionId of workspace.sessionIds) {
      if (!originalBySession.has(sessionId)) originalBySession.set(sessionId, workspace)
    }
  }

  const assignments = new Map<SessionId, DisplayGroupAssignment>()
  const movedOut = new Map<WorkspaceId, Set<SessionId>>()
  const movedIn = new Map<WorkspaceId, SessionId[]>()

  for (const sessionId of list.ids) {
    const session = list.byId[sessionId]
    if (session === undefined || session.blank || session.origin === 'subagent' || session.origin === 'side') continue
    const actualCwd = selectSessionDirectory(list, sessionId)
    const resolved = resolveSessionTarget(session, actualCwd, workspaces, local, configured, scheduleIndex)
    if (resolved === undefined) continue
    const original = originalBySession.get(sessionId)
    if (original?.workspaceId === resolved.targetWorkspaceId) continue
    assignments.set(sessionId, {
      targetWorkspaceId: resolved.targetWorkspaceId,
      originalWorkspaceId: original?.workspaceId,
      originalWorkspaceLabel: original?.title,
      source: resolved.source,
      ...(resolved.ruleId === undefined ? {} : { ruleId: resolved.ruleId }),
    })
    if (original !== undefined) {
      let set = movedOut.get(original.workspaceId)
      if (set === undefined) {
        set = new Set<SessionId>()
        movedOut.set(original.workspaceId, set)
      }
      set.add(sessionId)
    }
    const targetList = movedIn.get(resolved.targetWorkspaceId)
    if (targetList === undefined) movedIn.set(resolved.targetWorkspaceId, [sessionId])
    else targetList.push(sessionId)
  }

  if (assignments.size === 0) return { workspaces, assignments }

  const projected = workspaces.map((workspace) => {
    const out = movedOut.get(workspace.workspaceId)
    const incoming = movedIn.get(workspace.workspaceId)
    if (out === undefined && incoming === undefined) return workspace
    const kept = out === undefined
      ? [...workspace.sessionIds]
      : workspace.sessionIds.filter(id => !out.has(id))
    const seen = new Set<SessionId>(kept)
    for (const id of incoming ?? []) {
      if (!seen.has(id)) {
        seen.add(id)
        kept.push(id)
      }
    }
    return { ...workspace, sessionIds: kept }
  })

  return { workspaces: projected, assignments }
}

/**
 * Determine whether restoring a Session to its original Host Workspace should clear its local override
 * or write an explicit `null` exemption (because a rule or Host Config would otherwise still move it).
 * @param sessionId - Session being restored.
 * @param workspaces - authoritative Host Workspaces.
 * @param list - current Session list snapshot.
 * @param localConfig - browser-local persisted overrides and rules.
 * @param hostConfig - optional Host-synced Config overrides and rules.
 * @param scheduleIndex - live Host schedule index, when available.
 * @returns `'clear'` when deleting the local entry suffices, or `'pin-original'` when an explicit `null` is needed.
 */
export function resolveRestoreMode(
  sessionId: SessionId,
  workspaces: readonly WorkspaceView[],
  list: SessionListState,
  localConfig?: DisplayGroupingConfig,
  hostConfig?: DisplayGroupingConfig,
  scheduleIndex: ScheduleSessionIndex = EMPTY_SCHEDULE_SESSION_INDEX,
): 'clear' | 'pin-original' {
  const local = normalizeDisplayGrouping(localConfig)
  const restSessions = Object.fromEntries(
    Object.entries(local.sessions).filter(([key]) => key !== sessionId),
  )
  const withoutSession = projectDisplayWorkspaces(
    workspaces,
    list,
    { sessions: restSessions, rules: local.rules },
    hostConfig,
    scheduleIndex,
  )
  return withoutSession.assignments.has(sessionId) ? 'pin-original' : 'clear'
}

/**
 * Merge an imported display-grouping mapping into an existing local mapping.
 * @param current - existing local mapping.
 * @param incoming - validated imported mapping.
 * @param mode - `'merge'` overlays sessions and upserts rules by id; `'replace'` replaces both.
 * @returns updated normalized local mapping.
 */
export function mergeDisplayGrouping(
  current: DisplayGroupingConfig | undefined,
  incoming: DisplayGroupingConfig,
  mode: 'merge' | 'replace',
): NormalizedDisplayGrouping {
  const next = normalizeDisplayGrouping(incoming)
  if (mode === 'replace') {
    return {
      sessions: { ...next.sessions },
      rules: next.rules.map(rule => ({ ...rule, target: { ...rule.target } })),
    }
  }
  const base = normalizeDisplayGrouping(current)
  const sessions: Record<string, DisplayGroupTarget | null> = { ...base.sessions }
  for (const [sessionId, target] of Object.entries(next.sessions)) {
    sessions[sessionId] = target === null ? null : { ...target }
  }
  const rules = base.rules.map(rule => ({ ...rule, target: { ...rule.target } }))
  for (const rule of next.rules) {
    const copy: DisplayGroupRule = { ...rule, target: { ...rule.target } }
    const index = rules.findIndex(existing => existing.id === rule.id)
    if (index === -1) rules.push(copy)
    else rules[index] = copy
  }
  return { sessions, rules }
}

/**
 * Parse and validate a JSON display-grouping mapping document at the import boundary.
 * @param raw - raw JSON string from a local file or user paste.
 * @returns validated normalized mapping, or a structured parse error code.
 */
export function parseDisplayGroupingJson(raw: string): DisplayGroupingParseResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_error: unknown) {
    // Malformed JSON is surfaced through the dialog's localized validation message.
    return { ok: false, error: 'invalidJson' }
  }
  if (!isPlainRecord(parsed) || (!Object.hasOwn(parsed, 'sessions') && !Object.hasOwn(parsed, 'rules'))
    || Object.keys(parsed).some(key => key !== 'sessions' && key !== 'rules')) {
    return { ok: false, error: 'invalidRoot' }
  }
  const sessionsRaw = parsed.sessions
  const rulesRaw = parsed.rules
  const sessions: Record<string, DisplayGroupTarget | null> = {}
  if (sessionsRaw !== undefined) {
    if (!isPlainRecord(sessionsRaw)) return { ok: false, error: 'invalidSessions' }
    for (const [sessionId, value] of Object.entries(sessionsRaw)) {
      if (sessionId.trim() === '' || sessionId === '__proto__') return { ok: false, error: 'invalidSessions' }
      if (value === null) {
        sessions[sessionId] = null
        continue
      }
      const target = parseTarget(value)
      if (target === undefined) return { ok: false, error: 'invalidSessions' }
      sessions[sessionId] = target
    }
  }
  const rules: DisplayGroupRule[] = []
  if (rulesRaw !== undefined) {
    if (!Array.isArray(rulesRaw)) return { ok: false, error: 'invalidRules' }
    const seenIds = new Set<string>()
    for (const entry of rulesRaw) {
      const rule = parseRule(entry)
      if (rule === undefined || seenIds.has(rule.id)) return { ok: false, error: 'invalidRules' }
      seenIds.add(rule.id)
      rules.push(rule)
    }
  }
  return { ok: true, value: { sessions, rules } }
}

/**
 * Serialize a display-grouping mapping as pretty-printed JSON for export or editing.
 * @param config - display-grouping mapping to serialize.
 * @returns formatted JSON string.
 */
export function serializeDisplayGroupingJson(config: DisplayGroupingConfig | undefined): string {
  const normalized = normalizeDisplayGrouping(config)
  return JSON.stringify({ sessions: normalized.sessions, rules: normalized.rules }, null, 2)
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const INVALID_FIELD = Symbol('invalid')

function optionalStringField(record: Record<string, unknown>, key: string): string | undefined | typeof INVALID_FIELD {
  const raw = record[key]
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') return INVALID_FIELD
  return nonEmpty(raw)
}

function parseTarget(raw: unknown): DisplayGroupTarget | undefined {
  if (!isPlainRecord(raw)) return undefined
  const workspaceId = optionalStringField(raw, 'workspaceId')
  const workspacePath = optionalStringField(raw, 'workspacePath')
  const workspaceTitle = optionalStringField(raw, 'workspaceTitle')
  if (workspaceId === INVALID_FIELD || workspacePath === INVALID_FIELD || workspaceTitle === INVALID_FIELD) return undefined
  const target: DisplayGroupTarget = {
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(workspacePath === undefined ? {} : { workspacePath }),
    ...(workspaceTitle === undefined ? {} : { workspaceTitle }),
  }
  return hasDisplayGroupTarget(target) ? target : undefined
}

function parseRule(raw: unknown): DisplayGroupRule | undefined {
  if (!isPlainRecord(raw)) return undefined
  const id = optionalStringField(raw, 'id')
  if (id === undefined || id === INVALID_FIELD) return undefined
  const target = parseTarget(raw.target)
  if (target === undefined) return undefined
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') return undefined
  if (raw.includeSubdirs !== undefined && typeof raw.includeSubdirs !== 'boolean') return undefined
  const scheduleId = optionalStringField(raw, 'scheduleId')
  const scheduleTitle = optionalStringField(raw, 'scheduleTitle')
  const sourceCwd = optionalStringField(raw, 'sourceCwd')
  const titlePrefix = optionalStringField(raw, 'titlePrefix')
  const titleIncludes = optionalStringField(raw, 'titleIncludes')
  if (
    scheduleId === INVALID_FIELD || scheduleTitle === INVALID_FIELD || sourceCwd === INVALID_FIELD
    || titlePrefix === INVALID_FIELD || titleIncludes === INVALID_FIELD
  ) return undefined
  const rule: DisplayGroupRule = {
    id,
    target,
    ...(raw.enabled === undefined ? {} : { enabled: raw.enabled }),
    ...(scheduleId === undefined ? {} : { scheduleId }),
    ...(scheduleTitle === undefined ? {} : { scheduleTitle }),
    ...(sourceCwd === undefined ? {} : { sourceCwd }),
    ...(raw.includeSubdirs === undefined ? {} : { includeSubdirs: raw.includeSubdirs }),
    ...(titlePrefix === undefined ? {} : { titlePrefix }),
    ...(titleIncludes === undefined ? {} : { titleIncludes }),
  }
  return hasRuleMatcher(rule) ? rule : undefined
}
