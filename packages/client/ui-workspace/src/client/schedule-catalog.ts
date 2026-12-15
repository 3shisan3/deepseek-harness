/**
 * Optional Host schedule catalog & delivery history observer for display grouping.
 *
 * Subscribes only when the `remote.schedule` service is active and the current Peer
 * holds `schedule/catalog` access. History links also require `schedule/history`.
 * When the catalog is unavailable, publishes an empty index so
 * title- and cwd-based rules continue working without requiring the schedule plugin.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ClientRemote, RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { ScheduleDeliveryHistoryRequest, ScheduleId } from '@deepseek-ai/dsh-schedule/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import {
  buildScheduleSessionIndex, EMPTY_SCHEDULE_SESSION_INDEX, type ScheduleSessionIndex,
} from './display-grouping.ts'

/** Bounded history page size read per `new`-target task to link historical deliveries. */
const HISTORY_PAGE_LIMIT = 100
/** Host maximum for deliveryHistoryRecords. A lower live retention setting only takes effect on append. */
const MAX_SAVED_DELIVERIES = 10_000

/**
 * Observe the Host schedule catalog and `new`-target delivery history whenever available.
 * @param ctx - Workspace plugin Client context.
 * @returns observable schedule session index that stays empty when schedule RPCs are absent.
 */
export function observeScheduleSessionIndex(ctx: Context): ObservableSnapshot<ScheduleSessionIndex> {
  const store = createSnapshotStore<ScheduleSessionIndex>(EMPTY_SCHEDULE_SESSION_INDEX)
  ctx.inject(['remote.schedule'], (scheduleCtx) => {
    scheduleCtx.remoteAccess.whenAccess('schedule/catalog', () => {
      let epoch = 0
      let disposed = false
      let historyAllowed = false
      const refresh = (): void => {
        const current = ++epoch
        const stale = () => disposed || current !== epoch
        void loadScheduleIndex(scheduleCtx, historyAllowed, stale).then((index) => {
          if (!stale() && index !== undefined) store.set(index)
        })
      }
      const stopChanged = scheduleCtx.remote.$on('schedule/changed', refresh)
      const stopReset = scheduleCtx.on('connection/reset', refresh)
      const stopHistory = scheduleCtx.remoteAccess.whenAccess('schedule/history', () => {
        historyAllowed = true
        refresh()
        return () => {
          historyAllowed = false
          if (disposed) return
          store.set(EMPTY_SCHEDULE_SESSION_INDEX)
          refresh()
        }
      })
      // An existing history grant starts the initial refresh synchronously.
      if (epoch === 0) refresh()
      return () => {
        disposed = true
        stopHistory()
        stopChanged()
        stopReset()
        store.set(EMPTY_SCHEDULE_SESSION_INDEX)
      }
    })
  })
  return store
}

async function settle<T>(call: () => Promise<RemoteResult<T>>): Promise<RemoteResult<T> | undefined> {
  try {
    return await call()
  } catch (_error: unknown) {
    // Keep the previous index on catalog failure and only the collected pages on history failure.
    return undefined
  }
}

async function readCatalog(schedule: ClientRemote['schedule']) {
  const result = await settle(() => schedule.catalog())
  if (!result?.ok) return undefined
  // Do not hold task prompts while fetching delivery pages.
  return result.value.map(({ id, title, target, lastDelivery }) => ({
    id, title, target, ...(lastDelivery === undefined ? {} : { lastDelivery }),
  }))
}

async function readHistoryIds(
  schedule: ClientRemote['schedule'],
  id: ScheduleId,
  stale: () => boolean,
): Promise<SessionId[]> {
  const ids: SessionId[] = []
  const seen = new Set<NonNullable<ScheduleDeliveryHistoryRequest['before']>>()
  let before: ScheduleDeliveryHistoryRequest['before']
  while (!stale() && ids.length < MAX_SAVED_DELIVERIES) {
    const result = await settle(() => schedule.history({
      id, limit: HISTORY_PAGE_LIMIT, ...(before === undefined ? {} : { before }),
    }))
    if (stale() || !result?.ok || !('records' in result.value) || result.value.id !== id) break
    const { records, nextBefore } = result.value
    if (records.length === 0 || (nextBefore !== undefined && seen.has(nextBefore))) break
    for (const record of records) ids.push(record.targetSessionId)
    if (nextBefore === undefined) break
    seen.add(nextBefore)
    before = nextBefore
  }
  return ids
}

async function loadScheduleIndex(
  ctx: Context,
  historyAllowed: boolean,
  stale: () => boolean,
): Promise<ScheduleSessionIndex | undefined> {
  const schedule = ctx.get('remote.schedule') as ClientRemote['schedule'] | undefined
  if (schedule === undefined) return undefined
  const entries = await readCatalog(schedule)
  if (stale() || entries === undefined) return undefined
  if (!historyAllowed || typeof schedule.history !== 'function') return buildScheduleSessionIndex(entries)
  const historyBySchedule: Record<string, SessionId[]> = {}
  const newTargetTasks = entries.filter(entry => entry.target.kind === 'new')
  await Promise.all(newTargetTasks.map(async ({ id }) => {
    historyBySchedule[id] = await readHistoryIds(schedule, id, stale)
  }))
  if (stale()) return undefined
  return buildScheduleSessionIndex(entries, historyBySchedule)
}
