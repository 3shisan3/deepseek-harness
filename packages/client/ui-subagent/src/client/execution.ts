/** Read only structured execution facts; never use task text, reports or event payloads as labels. */
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionPanelActivityItem } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentCatalogEntry } from '@deepseek-ai/dsh-subagent/client'
import type { SubagentKey } from './locales.ts'

const MONITOR = 'subagentExecution'
type Projections = SessionListState['projectionsBySession']
type Fields = Record<string, unknown>

function record(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function records(value: unknown): Fields[] {
  return Array.isArray(value) ? value.filter(record) : []
}

function monitor(projections: Projections, id: SessionId): Fields | undefined {
  const values = projections[id]?.values
  const data = values && MONITOR in values ? values[MONITOR] : undefined
  return record(data) && data.owner === id ? data : undefined
}

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\w.@:+/-]+(?: \/ [\w.@:+/-]+)?$/.test(value) && value.length <= 160 ? value : undefined
}

function cli(call: Fields | undefined, provider: unknown): string | undefined {
  const tool = call?.tool ?? provider
  if (tool === 'codebuddy') return 'CodeBuddy'
  if (tool === 'codebuddy_intl') return 'CodeBuddy Intl'
  const runtime = tool === 'subagent_oar' ? call?.runtime : tool
  if (runtime === 'codex' || runtime === 'subagent_codex') return 'Codex'
  if (runtime === 'antigravity' || runtime === 'agy') return 'Antigravity (agy)'
  return identifier(provider)
}

/** Displayable facts from the child Session and optional parent monitor. */
export interface Execution {
  status: SessionPanelActivityItem['status']
  label: SubagentKey
  activity?: SubagentKey | undefined
  backend?: string | undefined
  model?: { source: 'detail.actual' | 'detail.request' | 'detail.config' | 'detail.specified'; value: string } | undefined
  end?: number | undefined
}

function modelOf(work: Fields | undefined, call: Fields | undefined, summary: SessionSummary | undefined): Execution['model'] {
  const actual = identifier(work?.actual)
  if (actual) return { source: 'detail.actual', value: actual }
  const selection = summary?.projectionValues?.modelSelection
  const route = (choice: { provider: string; model: string } | null | undefined) => choice && identifier(`${choice.provider} / ${choice.model}`)
  const request = identifier(work?.requested) ?? route(selection?.lastUsed)
  if (request) return { source: 'detail.request', value: request }
  const configured = identifier(work?.selected) ?? route(selection?.next)
  if (configured) return { source: 'detail.config', value: configured }
  const specified = identifier(call?.specified)
  return specified ? { source: 'detail.specified', value: specified } : undefined
}

/**
 * Resolve a catalog entry without inferring success from the end of its launch call.
 * @param projections - held Session projections.
 * @param parent - owner of the catalog.
 * @param entry - direct child.
 * @param summary - local Session list row, if known.
 * @param statuses - live Session states.
 * @returns compact facts for the tree and activity panel.
 */
export function executionOf(
  projections: Projections, parent: SessionId, entry: SubagentCatalogEntry,
  summary: SessionSummary | undefined, statuses: SessionStatusSnapshot,
): Execution {
  const data = monitor(projections, parent)
  const external = entry.mode === 'external'
  const name = external || entry.mode === 'continuable' ? entry.name : undefined
  const matches = name ? records(data?.calls).filter(call => call.ack === name) : []
  const call = matches.length === 1 ? matches[0] : undefined
  const link = records(data?.children).find(child => child.id === entry.id)
  const childWork = external ? undefined : monitor(projections, entry.id)?.work
  const work = record(childWork) ? childWork : undefined
  const current = external ? undefined : statuses.get(entry.id)
  const timing = external ? undefined : summary?.projectionValues?.subagentTiming
  const running = external ? link?.active === true : current?.running ?? summary?.running
  const facts: Execution = {
    status: 'inactive', label: 'detail.unknown',
    backend: external ? cli(call, link?.provider) : identifier(work?.provider),
    model: modelOf(work, call, external ? undefined : summary),
  }
  if (external && typeof link?.end === 'number' && link.end >= entry.createdAt && link.end > 0) facts.end = link.end
  if (running && facts.end === undefined) {
    facts.status = 'running'
    facts.label = 'activity.running'
    const kind = records(work?.events).at(-1)?.kind
    if (current?.pendingInteraction) facts.activity = 'detail.waiting'
    else if (kind === 'invoke') facts.activity = 'detail.tool'
    else if (kind === 'step') facts.activity = 'detail.step'
    return facts
  }
  const stop = external ? link?.stop : work?.stop
  if (timing?.lastTurnCompleted === true || stop === 'completed') {
    return { ...facts, status: 'done', label: 'activity.completed' }
  }
  if (stop === 'error') return { ...facts, status: 'failed', label: 'detail.failed' }
  if (stop === 'aborted' || stop === 'interrupted') return { ...facts, status: 'canceled', label: 'detail.stopped' }
  if (identifier(stop) || facts.end !== undefined) facts.label = 'detail.settled'
  else if (!external && (current?.running === false || timing || summary?.updatedAt)) facts.label = 'activity.inactive'
  return facts
}
