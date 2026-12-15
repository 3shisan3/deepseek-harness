/** Passive last-Turn checks for eligible schedule rows. No Session or history payload is retained. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionRemote } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionEventsPage, SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { useEffect, useMemo, useState } from 'react'
import type { WorkspaceBrowserInjected } from './contract/slots.ts'

type RunCheck = NonNullable<WorkspaceBrowserInjected['checkScheduleRun']>
type Versions = ReadonlyMap<SessionId, number>

// The list has no final Turn reason. The message budget cuts the start of the page, not its trailing events.
function completed({ records, cursor }: SessionEventsPage): boolean {
  let last: SessionWireEvent | undefined
  let latest = -1
  for (const { event } of records) {
    latest = Math.max(latest, event.seq)
    if (event.type !== 'turn/start' && event.type !== 'turn/end' && event.type !== 'agent/inbox/spliced') continue
    if (last === undefined || event.seq > last.seq) last = event
  }
  if (latest !== cursor || last?.type !== 'turn/end') return false
  const data = last.data
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false
  const reason = data['reason']
  return reason !== null && typeof reason === 'object' && !Array.isArray(reason) && reason['kind'] === 'completed'
}

/**
 * Create a sidebar-only check that neither selects nor resumes a Session.
 * @param ctx - Workspace plugin context with access and live interaction snapshots.
 * @returns A read that reports false on cancellation, denial, missing data or failure.
 */
export function createScheduleRunCheck(ctx: Context): RunCheck {
  return async (id, signal) => {
    try {
      const session = ctx.get('remote.session') as SessionRemote | undefined
      if (session === undefined || signal.aborted) return false
      const access = ctx.remoteAccess.source('session', id, 'session/events')
      const canRead = (): boolean => {
        const status = ctx.uiSession.sessionStatus.getSnapshot().get(id)
        return !signal.aborted && access.getSnapshot() && status?.running === false
          && status.pendingInteraction === undefined && !status.completionFailed
      }
      if (!canRead()) return false
      const result = await session.events({ address: { kind: 'session', sessionId: id }, maxMessages: 1 }, signal)
      return result.ok && canRead() && completed(result.value)
    } catch (_unavailable) {
      // An unavailable history service leaves the row visible.
      return false
    }
  }
}

const MAX_READS = 4
type Successes = { check: RunCheck | undefined; versions: Versions }

function createQueue(publish: (result: Successes) => void) {
  const checked = new Map<SessionId, number>()
  const running = new Map<SessionId, AbortController>()
  let successes = new Map<SessionId, number>()
  let check: RunCheck | undefined
  let pending: Iterator<[SessionId, number]> | undefined
  let active = 0

  function drain(): void {
    while (check && pending && active < MAX_READS) {
      const next = pending.next()
      if (next.done) {
        pending = undefined
        break
      }
      const [id, version] = next.value
      if (checked.has(id)) continue
      const controller = new AbortController()
      checked.set(id, version)
      running.set(id, controller)
      active++
      void run(check, id, version, controller.signal)
    }
  }

  async function run(read: RunCheck, id: SessionId, version: number, signal: AbortSignal): Promise<void> {
    let ok: boolean
    try {
      ok = await read(id, signal)
    } catch (_failed) {
      ok = false
    }
    if (!signal.aborted) {
      running.delete(id)
      if (ok) {
        successes = new Map(successes).set(id, version)
        publish({ check, versions: successes })
      }
    }
    // An aborted request still occupies a slot until its promise settles.
    active--
    drain()
  }

  return {
    update(candidates: Versions, read: RunCheck | undefined) {
      let removed = false
      for (const [id, version] of checked) {
        if (check === read && candidates.get(id) === version) continue
        running.get(id)?.abort()
        running.delete(id)
        checked.delete(id)
        if (successes.has(id)) {
          if (!removed) successes = new Map(successes)
          successes.delete(id)
          removed = true
        }
      }
      check = read
      if (removed) publish({ check, versions: successes })
      pending = read && candidates.entries()
      drain()
    },
    dispose() {
      pending = undefined
      for (const controller of running.values()) controller.abort()
      running.clear()
      checked.clear()
      successes = new Map()
    },
  }
}

/**
 * Check each candidate version once, including failed reads, while it remains eligible.
 * @param candidates - Idle scheduled Session ids and their list updatedAt values.
 * @param check - Injected passive check. Without it, no reads run and no rows qualify.
 * @returns Only confirmed successes for current candidate versions.
 */
export function useSuccessfulRuns(candidates: Versions, check: RunCheck | undefined): Versions {
  const [result, publish] = useState<Successes>(() => ({ check, versions: new Map() }))
  const [queue] = useState(() => createQueue(publish))
  useEffect(() => () => { queue.dispose() }, [queue])
  useEffect(() => { queue.update(candidates, check) }, [queue, candidates, check])
  return useMemo(() => {
    if (result.check !== check) return new Map<SessionId, number>()
    for (const [id, version] of result.versions) {
      if (candidates.get(id) !== version) {
        return new Map([...result.versions].filter(([key, value]) => candidates.get(key) === value))
      }
    }
    return result.versions
  }, [candidates, check, result])
}
