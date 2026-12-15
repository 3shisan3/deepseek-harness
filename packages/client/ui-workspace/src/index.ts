/**
 * Workspace picker plugin, node half. The browser half ships via
 * exports["./client"], discovered through the package.json dsh.client
 * declaration. The Host behavior is this plugin's configuration: its volatile
 * fields are the live values the browser receives through its synced Config.
 */
import z from '@deepseek-ai/schemastery'
import type {
  DisplayGroupRule, DisplayGroupTarget, DisplayGroupingConfig, WorkspaceNavigationConfig,
} from './types.ts'

const DisplayGroupTargetSchema = z.object({
  workspaceId: z.string(),
  workspacePath: z.string(),
  workspaceTitle: z.string(),
})

const DisplayGroupRuleSchema = z.object({
  id: z.string().required(),
  target: DisplayGroupTargetSchema.required(),
  enabled: z.boolean(),
  scheduleId: z.string(),
  scheduleTitle: z.string(),
  sourceCwd: z.string(),
  includeSubdirs: z.boolean(),
  titlePrefix: z.string(),
  titleIncludes: z.string(),
})

const DisplayGroupingSchema = z.object({
  sessions: z.dict(z.union([DisplayGroupTargetSchema, z.const(null)])).default({}),
  rules: z.array(DisplayGroupRuleSchema).default([]),
})

/** Live Workspace navigation preferences; the browser receives them through its synced Config. */
export type Config = WorkspaceNavigationConfig
export type { DisplayGroupRule, DisplayGroupTarget, DisplayGroupingConfig }

/** Live Workspace navigation preferences projected to the browser. */
export const Config = z.object({
  recentViewLimit: z.natural().default(10).volatile(),
  displayGrouping: DisplayGroupingSchema.default({ sessions: {}, rules: [] }).volatile(),
})

/** Register the browser plugin without Host behavior. */
export function apply(): void {}
