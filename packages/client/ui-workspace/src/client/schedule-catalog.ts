/**
 * Optional Host schedule catalog & delivery history observer for display grouping.
 *
 * Subscribes only when the `remote.schedule` service is active and the current Peer
 * holds `schedule/catalog` access. When unavailable, publishes an empty index so
 * title- and cwd-based rules continue working without requiring the schedule plugin.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ClientRemote, RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import {
  buildScheduleSessionIndex, EMPTY_SCHEDULE_SESSION_INDEX, type ScheduleSessionIndex,
} from './display-grouping.ts'

/** Bounded history page size read per `new`-target task to link historical deliveries. */
const HISTORY_PAGE_LIMIT = 100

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
      const refresh = (): void => {
        const current = ++epoch
        void loadScheduleIndex(scheduleCtx, () => disposed || current !== epoch).then((index) => {
          if (!disposed && current === epoch && index !== undefined) store.set(index)
        })
      }
      const stopChanged = scheduleCtx.remote.$on('schedule/changed', refresh)
      const stopReset = scheduleCtx.on('connection/reset', refresh)
      refresh()
      return () => {
        disposed = true
        epoch += 1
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
    // Schedule RPC failure leaves the previous index intact; display grouping falls back to title/cwd rules.
    return undefined
  }
}

async function loadScheduleIndex(
  ctx: Context,
  stale: () => boolean,
): Promise<ScheduleSessionIndex | undefined> {
  const schedule = ctx.get('remote.schedule') as ClientRemote['schedule'] | undefined
  if (schedule === undefined) return undefined
  const result = await settle(() => schedule.catalog())
  if (stale() || result === undefined || !result.ok) return undefined
  const entries: readonly ScheduleCatalogEntry[] = result.value
  const historyBySchedule: Record<string, SessionId[]> = {}
  const newTargetTasks = entries.filter(entry => entry.target.kind === 'new')
  if (newTargetTasks.length > 0 && typeof schedule.history === 'function') {
    await Promise.all(newTargetTasks.map(async (entry) => {
      const history = await settle(() => schedule.history({ id: entry.id, limit: HISTORY_PAGE_LIMIT }))
      if (stale() || history === undefined || !history.ok || !('records' in history.value)) return
      historyBySchedule[entry.id] = history.value.records.map(record => record.targetSessionId)
    }))
  }
  if (stale()) return undefined
  return buildScheduleSessionIndex(entries, historyBySchedule)
}
