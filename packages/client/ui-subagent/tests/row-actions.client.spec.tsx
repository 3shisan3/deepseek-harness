// @vitest-environment jsdom
/** Expanded execution details and Session navigation for subagent activity rows. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState, SessionProjectionSnapshot, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SubagentCatalogEntry } from '@deepseek-ai/dsh-subagent/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SubagentContent } from '../src/client/SubagentCatalog.tsx'
import { SubagentRowActions, type SubagentRowActionsProps } from '../src/client/SubagentRowActions.tsx'
import { en } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
})

const sid = (id: string) => id as SessionId
const ROOT = sid('root')
const t = makeTranslate(en) as SubagentRowActionsProps['t']

function summary(id: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return { id: sid(id), displayTitle: id, running: false, blank: false, updatedAt: 1, retainedBy: {}, ...over }
}

/** A Session list whose held catalogs list the given entries under each parent; `null` holds a projection without one. */
function listOf(
  catalogs: Readonly<Record<string, readonly SubagentCatalogEntry[] | null>>, summaries: readonly SessionSummary[] = [],
): SessionListState {
  const projectionsBySession: Record<SessionId, SessionProjectionSnapshot> = {}
  for (const [id, entries] of Object.entries(catalogs)) {
    projectionsBySession[sid(id)] = { state: 'ready', error: null, values: entries === null ? {} : { subagentCatalog: [...entries] } }
  }
  return {
    ids: summaries.map(row => row.id),
    byId: Object.fromEntries(summaries.map(row => [row.id, row])),
    phase: 'ready',
    projectionsBySession,
  }
}

const TREE = listOf({
  unrelated: null,
  root: [
    { id: sid('worker'), mode: 'continuable', name: 'worker', label: 'Scan the files', createdAt: 1 },
    { id: sid('titled'), mode: 'one-shot', createdAt: 2 },
    { id: sid('external'), mode: 'external', name: 'ci', createdAt: 3 },
  ],
  worker: [{ id: sid('nested'), mode: 'unknown', createdAt: 4 }],
}, [summary('titled', { title: 'Review the diff' })])

function mount(itemId: string) {
  const store = createSnapshotStore(TREE)
  const openChild = vi.fn()
  const openChildAside = vi.fn()
  const dismissOverlay = vi.fn()
  const props = { sessionId: ROOT, itemId, status: 'running', dismissOverlay, useSessions: bindSnapshotSelector(store), openChild, openChildAside, t } as
    Pick<SubagentRowActionsProps, 'sessionId' | 'itemId' | 'status' | 'dismissOverlay' | 'useSessions' | 'openChild' | 'openChildAside' | 't'>
  const view = render(<SubagentRowActions {...props as SubagentRowActionsProps} />)
  return { view, store, openChild, openChildAside, dismissOverlay }
}

describe('SubagentRowActions', () => {
  it('opens a subagent in the right Sidebar at the Session whose catalog lists it, then closes the overlay', () => {
    const { openChildAside, dismissOverlay } = mount('nested')
    fireEvent.click(screen.getByRole('button', { name: 'Open nested in sidebar' }))
    expect(openChildAside).toHaveBeenCalledWith({ parentSessionId: sid('worker'), childSessionId: sid('nested'), mode: 'unknown' })
    expect(dismissOverlay).toHaveBeenCalledOnce()
    cleanup()
    mount('worker')
    expect(screen.getByRole('button', { name: 'Open Scan the files in sidebar' })).not.toBeNull()
  })

  it('opens a nested child in the main view without triggering the sidebar', () => {
    const { openChild, openChildAside, dismissOverlay } = mount('nested')
    fireEvent.click(screen.getByRole('button', { name: 'Open nested in main view' }))
    expect(openChild).toHaveBeenCalledWith({ parentSessionId: sid('worker'), childSessionId: sid('nested'), mode: 'unknown' })
    expect(openChildAside).not.toHaveBeenCalled()
    expect(dismissOverlay).toHaveBeenCalledOnce()
  })

  it('offers nothing for an external task or a Session no held catalog lists', () => {
    expect(mount('external').view.container.childElementCount).toBe(0)
    expect(mount('missing').view.container.childElementCount).toBe(0)
  })

  it('follows the Session list: a renamed row renames its control, and a row no catalog lists drops it', () => {
    const { view, store } = mount('titled')
    const button = screen.getByRole('button', { name: 'Open Review the diff in sidebar' })
    // An unrelated change keeps the same control.
    act(() => { store.set({ ...TREE, byId: { ...TREE.byId, [sid('other')]: summary('other') } }) })
    expect(screen.getByRole('button', { name: 'Open Review the diff in sidebar' })).toBe(button)
    act(() => { store.set({ ...TREE, byId: { ...TREE.byId, [sid('titled')]: summary('titled', { title: 'Ship it' }) } }) })
    expect(screen.getByRole('button', { name: 'Open Ship it in sidebar' })).toBe(button)
    act(() => { store.set(listOf({ root: [] })) })
    expect(view.container.childElementCount).toBe(0)
    act(() => { store.set(listOf({})) })
    expect(view.container.childElementCount).toBe(0)
  })
})

describe('expanded subagent content', () => {
  function content(itemId: string, parentData?: object, childData?: object) {
    const projections = { ...TREE.projectionsBySession }
    for (const [id, data] of [[ROOT, parentData], [sid(itemId), childData]] as const) {
      if (data === undefined) continue
      const values = { ...projections[id]?.values, subagentExecution: data }
      projections[id] = { state: 'ready', error: null, values }
    }
    const store = createSnapshotStore({ ...TREE, projectionsBySession: projections })
    const props = {
      itemId, sessionId: ROOT, t, useSessions: bindSnapshotSelector(store),
      useSessionStatus: bindSnapshotSelector(createSnapshotStore(new Map())),
    }
    return render(<SubagentContent {...props as Parameters<typeof SubagentContent>[0]} />).container
  }

  it.each([
    ['subagent_oar', 'antigravity', 'Antigravity (agy)'],
    ['subagent_oar', 'codex', 'Codex'],
    ['subagent_codex', '', 'Codex'],
    ['codebuddy', '', 'CodeBuddy'],
    ['codebuddy_intl', '', 'CodeBuddy Intl'],
  ])('matches %s %s by acknowledgment, not the launch result', (tool, runtime, cli) => {
    const view = content('external', {
      owner: ROOT,
      calls: [{ tool, runtime, ack: 'ci', specified: 'example', task: 'hidden', end: 4 }],
      children: [{ id: 'external', stop: 'settled', end: 5003, report: 'hidden' }],
    })
    expect(screen.getByText(`${cli} · Specified: example`)).toBeTruthy()
    expect(screen.getByText('Settled · 5s')).toBeTruthy()
    expect(view.textContent).not.toContain('hidden')
  })

  it('uses the live child flag without assuming a model or exposing the call', () => {
    content('external', { owner: ROOT, children: [{ id: 'external', active: true }] })
    expect(screen.getByText('External CLI · Model not reported')).toBeTruthy()
    expect(screen.getByText(/^running · /)).toBeTruthy()
  })

  it.each([undefined, { owner: 'other', children: [{ id: 'external', active: true }] }])(
    'displays unknowns without the owning projection', (data) => {
      content('external', data)
      expect(screen.getByText('External CLI · Model not reported')).toBeTruthy()
      expect(screen.getByText('Status not reported')).toBeTruthy()
    },
  )

  it.each([
    [{ actual: 'response', requested: 'route', selected: 'selection' }, 'Actual: response'],
    [{ requested: 'route', selected: 'selection' }, 'Requested: route'],
    [{ selected: 'selection' }, 'Configured: selection'],
  ] as const)('distinguishes local model sources', (work, expected) => {
    const view = content('worker', undefined, { owner: 'worker', work: { ...work, events: [{ value: 'hidden' }] } })
    expect(screen.getByText(`Built-in · ${expected}`)).toBeTruthy()
    expect(view.textContent).not.toContain('hidden')
  })
})
