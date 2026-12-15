/** Workspace navigation configuration shared by the Host and Client faces; types only. */
import type { Volatile } from '@deepseek-ai/cordis'

/** Workspace selector used by display-only Session grouping overrides and rules. */
export interface DisplayGroupTarget {
  /** Match a registered Workspace by its id. */
  readonly workspaceId?: string
  /** Match a registered Workspace by its directory path (normalized across separators). */
  readonly workspacePath?: string
  /** Match a registered Workspace by its display title. */
  readonly workspaceTitle?: string
}

/**
 * Rule that displays matching historical and future Sessions under another Workspace
 * without changing execution cwd, Host membership, schedules, or logs.
 */
export interface DisplayGroupRule {
  /** Stable rule identifier used for toggling, deduplication, and removal. */
  readonly id: string
  /** Target Workspace selector where matched Sessions are displayed. */
  readonly target: DisplayGroupTarget
  /** Whether this rule is active; defaults to true when omitted. */
  readonly enabled?: boolean
  /** Match Sessions associated with a scheduled task id. */
  readonly scheduleId?: string
  /** Match Sessions named for a scheduled task (`<title>` or `<title> · ...`). */
  readonly scheduleTitle?: string
  /** Match Sessions whose actual working directory matches this path. */
  readonly sourceCwd?: string
  /** When true with `sourceCwd`, also match Sessions in subdirectories of `sourceCwd`. */
  readonly includeSubdirs?: boolean
  /** Match Sessions whose title starts with this prefix. */
  readonly titlePrefix?: string
  /** Match Sessions whose title contains this substring. */
  readonly titleIncludes?: string
}

/** Serializable cross-Workspace display-grouping mapping shared by Host Config and local import/export. */
export interface DisplayGroupingConfig {
  /** Per-Session overrides keyed by Session id; `null` explicitly restores the Session's original Workspace. */
  readonly sessions?: Readonly<Record<string, DisplayGroupTarget | null>>
  /** Ordered rules evaluated for historical and future Sessions; the first matching enabled rule wins. */
  readonly rules?: readonly DisplayGroupRule[]
}

/** Live Workspace navigation preferences; the browser receives every field through its synced Config. */
export interface WorkspaceNavigationConfig {
  /** Recently viewed Sessions needing no attention kept loaded besides the main-view Session. */
  recentViewLimit: Volatile<number>
  /** Optional display-only cross-Workspace Session grouping overrides and rules. */
  displayGrouping: Volatile<DisplayGroupingConfig>
}
