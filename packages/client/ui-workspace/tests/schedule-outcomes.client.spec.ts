// @vitest-environment jsdom
/** Passive schedule checks and the lifetime of versioned sidebar results. */
import { Context } from '@deepseek-ai/cordis'
import type { SessionRemote } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionHistoryRecord, SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { RemoteError, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createScheduleRunCheck, useSuccessfulRuns } from '../src/client/schedule-outcomes.ts'
import { provideSessionStatus } from './session-status.client.ts'

afterEach(cleanup)

const id = 'scheduled' as SessionId
const record = (seq: number, type: string, data: SessionWireEvent['data'] = {}): SessionHistoryRecord => ({
  type: 'event', event: { type, seq, time: 1, data },
})
const end = (seq: number, kind: string) => record(seq, 'turn/end', { turn: 1, reason: { kind } })
const page = (...records: SessionHistoryRecord[]) => ({
  ok: true as const, value: { records, cursor: Math.max(-1, ...records.map(row => row.event.seq)), hasMore: true },
})

async function fixture() {
  const root = new Context()
  onTestFinished(() => root.fiber.dispose())
  const status = provideSessionStatus(root)
  status.setUnread(id, false)
  const granted = createSnapshotStore(true)
  const source = vi.fn(() => granted)
  root.provide('remoteAccess', { source, whenAccess: vi.fn(), whenResourceAccess: vi.fn() })
  const remote = new TestRemote(root)
  const events = vi.fn<SessionRemote['events']>().mockResolvedValue(page(end(8, 'completed')))
  let check!: ReturnType<typeof createScheduleRunCheck>
  await root.plugin({
    inject: ['remote', 'remoteAccess', 'uiSession', 'uiSession.sessionStatus'],
    apply(ctx) { check = createScheduleRunCheck(ctx) },
  }).await()
  const controller = new AbortController()
  const read = () => check(id, controller.signal)
  const mount = () => { remote.provideNamespaces({ session: { events } }) }
  return { read, mount, events, status, granted, source, controller }
}

describe('schedule history tail', () => {
  it('uses the optional Cordis namespace without activation, requesting one message and the trailing events', async () => {
    const b = await fixture()
    expect(await b.read()).toBe(false)
    b.mount()
    b.events.mockResolvedValueOnce(page(record(6, 'assistant/message'), end(8, 'completed'), record(7, 'step/end'), record(9, 'title')))
    expect(await b.read()).toBe(true)
    expect(b.source).toHaveBeenCalledWith('session', id, 'session/events')
    expect(b.events).toHaveBeenCalledExactlyOnceWith({ address: { kind: 'session', sessionId: id }, maxMessages: 1 }, b.controller.signal)
  })

  it('uses sequence order and rejects missing, open, failed, interrupted and queued outcomes', async () => {
    const b = await fixture()
    b.mount()
    for (const records of [
      [], [record(6, 'assistant/message')], [record(8, 'turn/end', null)], [record(8, 'turn/end')],
      [record(9, 'turn/start'), end(8, 'completed')], [end(8, 'completed'), record(9, 'agent/inbox/spliced')],
      ...['error', 'aborted', 'blocked', 'interrupted', 'max-tokens', 'unknown'].map(kind => [end(9, kind), end(8, 'completed')]),
    ]) {
      b.events.mockResolvedValueOnce(page(...records))
      expect(await b.read()).toBe(false)
    }
    b.events.mockResolvedValueOnce(page(end(9, 'completed'), end(8, 'error')))
    expect(await b.read()).toBe(true)
  })

  it('does not read denied or waiting Sessions and discards results after access is lost', async () => {
    const b = await fixture()
    b.mount()
    b.granted.set(false)
    expect(await b.read()).toBe(false)
    b.granted.set(true)
    b.status.table.set(new Map([[id, {
      running: false, completionUnread: false, completionFailed: false,
      pendingInteraction: { key: 'question:1', kind: 'question', sessionId: id } as SessionPendingInteraction,
    }]]))
    expect(await b.read()).toBe(false)
    expect(b.events).not.toHaveBeenCalled()
    b.status.setUnread(id, false)
    const pending = b.read()
    b.granted.set(false)
    expect(await pending).toBe(false)
    expect(b.events).toHaveBeenCalledTimes(1)
  })

  it('keeps rows visible on rejected, failed or aborted reads', async () => {
    const b = await fixture()
    b.mount()
    b.events.mockRejectedValueOnce(new Error('offline'))
    b.events.mockResolvedValueOnce({ ok: false, error: new RemoteError('gateway/internal', 'unavailable', {}) })
    expect(await b.read()).toBe(false)
    expect(await b.read()).toBe(false)
    const pending = b.read()
    b.controller.abort()
    expect(await pending).toBe(false)
    expect(await b.read()).toBe(false)
    expect(b.events).toHaveBeenCalledTimes(3)
  })
})

type Check = ReturnType<typeof createScheduleRunCheck>
const versions = (count: number) => new Map(Array.from({ length: count }, (_, i) => [`run-${i}` as SessionId, 1] as const))

describe('sidebar schedule outcomes', () => {
  it('checks at most four versions concurrently and reuses pending, negative and successful checks on list changes', async () => {
    const candidates = versions(7)
    const calls = Array.from(candidates, () => Promise.withResolvers<boolean>())
    let next = 0
    const check = vi.fn<Check>(() => calls[next++]!.promise)
    const view = renderHook(rows => useSuccessfulRuns(rows, check), { initialProps: candidates })
    expect(check).toHaveBeenCalledTimes(4)
    view.rerender(new Map(candidates))
    expect(check).toHaveBeenCalledTimes(4)
    await act(async () => { calls[0]!.resolve(true); calls[1]!.resolve(false); calls[2]!.reject(new Error('offline')) })
    expect(check).toHaveBeenCalledTimes(7)
    await act(async () => { for (const call of calls.slice(3)) call.resolve(true) })
    const expected = new Map(candidates)
    expected.delete('run-1' as SessionId)
    expected.delete('run-2' as SessionId)
    expect(view.result.current).toEqual(expected)
    view.rerender(new Map([...candidates].reverse()))
    expect(check).toHaveBeenCalledTimes(7)
    expect(view.result.current).toEqual(expected)
  })

  it('drops stale successes and ignores late replies even if the original version is eligible again', async () => {
    const first = Promise.withResolvers<boolean>()
    const second = Promise.withResolvers<boolean>()
    const check = vi.fn<Check>().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValue(false)
    const rows = new Map([[id, 1]])
    const view = renderHook(input => useSuccessfulRuns(input, check), { initialProps: rows })
    view.rerender(new Map([[id, 2]]))
    expect(check.mock.calls[0]![1].aborted).toBe(true)
    await act(async () => { second.resolve(true) })
    expect(view.result.current.get(id)).toBe(2)
    view.rerender(new Map())
    expect(view.result.current.size).toBe(0)
    view.rerender(rows)
    await act(async () => { first.resolve(true) })
    expect(view.result.current.size).toBe(0)
    expect(check).toHaveBeenCalledTimes(3)
  })

  it('cancels in-flight work and never starts queued reads after disable or unmount', async () => {
    const rows = versions(9)
    const pending = Promise.withResolvers<boolean>()
    const check = vi.fn<Check>(() => pending.promise)
    const view = renderHook((read: Check | undefined) => useSuccessfulRuns(rows, read), { initialProps: check })
    view.rerender(undefined)
    expect(view.result.current.size).toBe(0)
    expect(check.mock.calls.every(([, signal]) => signal.aborted)).toBe(true)
    view.rerender(check)
    expect(check).toHaveBeenCalledTimes(4)
    view.unmount()
    await act(async () => { pending.resolve(true) })
    expect(check).toHaveBeenCalledTimes(4)
  })

  it('aborts active reads on unmount and does not refill vacated slots', async () => {
    const rows = versions(6)
    const pending = Promise.withResolvers<boolean>()
    const check = vi.fn<Check>(() => pending.promise)
    const view = renderHook(() => useSuccessfulRuns(rows, check))
    expect(check).toHaveBeenCalledTimes(4)
    view.unmount()
    expect(check.mock.calls.every(([, signal]) => signal.aborted)).toBe(true)
    await act(async () => { pending.resolve(true) })
    expect(check).toHaveBeenCalledTimes(4)
  })
})
