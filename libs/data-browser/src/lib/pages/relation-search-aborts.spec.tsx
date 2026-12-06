import React, { useMemo } from 'react'
import { act, fireEvent, render, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Form } from '@nestledjs/forms'
import { SearchQueryProvider, type UseSearchQuery } from '@nestledjs/forms-core'
import { AdminDataProvider, withSilentAborts } from '../context/AdminDataContext'
import { buildFormFields } from '../utils/graphql-utils'
import type { DatabaseModel } from '../types'

// A test harness for the "The operation was aborted." errors seen after every save on the edit
// page. It renders the real @nestledjs/forms search select with the fields buildFormFields makes,
// against a search adapter that behaves like Apollo Client 4's `refetch`: starting a search
// cancels the one in flight, whose promise rejects with an AbortError.

vi.mock('react-router', () => ({
  Link: ({ to, children, ...props }: any) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}))

const abortError = () => new DOMException('The operation was aborted.', 'AbortError')

let inFlight: ((reason: unknown) => void) | null = null
const refetch = vi.fn(
  () =>
    new Promise<{ data?: unknown }>((_resolve, reject) => {
      inFlight?.(abortError())
      inFlight = reject
    }),
)
const data = { organizations: [{ id: 'org-1', name: 'First org' }] }
const useApolloLikeSearch: UseSearchQuery = (() =>
  useMemo(() => ({ data, loading: false, refetch }), [])) as UseSearchQuery

const inviteModel: DatabaseModel = {
  name: 'Invite',
  pluralName: 'Invites',
  fields: [
    { name: 'id', type: 'String', kind: 'scalar', isId: true },
    { name: 'email', type: 'String', kind: 'scalar', isOptional: false },
    {
      name: 'organization',
      type: 'Organization',
      kind: 'object',
      relationName: 'InviteToOrganization',
      relationFromFields: ['organizationId'],
      isOptional: false,
    },
  ],
} as DatabaseModel
const organizationModel: DatabaseModel = {
  name: 'Organization',
  fields: [
    { name: 'id', type: 'String', kind: 'scalar', isId: true },
    { name: 'name', type: 'String', kind: 'scalar' },
  ],
}
const databaseModels = [inviteModel, organizationModel]
const sdk = { __AdminOrganizations: { kind: 'Document', definitions: [] } }

/** The edit form as the edit page renders it: fields rebuilt from a fresh record each render. */
function EditForm({ saving }: Readonly<{ saving: boolean }>) {
  const fields = buildFormFields(sdk, inviteModel, 'update', {
    currentItem: {
      id: 'invite-1',
      email: 'ada@example.com',
      organizationId: 'org-1',
      organization: { id: 'org-1', name: 'First org' },
    },
    isSubmitting: saving,
    databaseModels,
  })
  return <Form id="edit-invite-form" fields={fields} submit={() => undefined} />
}

function renderEditForm(saving = false) {
  const ui = (isSaving: boolean) => (
    <SearchQueryProvider useSearchQuery={useApolloLikeSearch}>
      <AdminDataProvider sdk={sdk} databaseModels={databaseModels} formTheme={{}}>
        <EditForm saving={isSaving} />
      </AdminDataProvider>
    </SearchQueryProvider>
  )
  const view = render(ui(saving))
  return { ...view, rerenderSaving: (isSaving: boolean) => view.rerender(ui(isSaving)) }
}

describe('relation picker searches and aborts', () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)

  beforeEach(() => {
    refetch.mockClear()
    inFlight = null
    unhandled.length = 0
    process.on('unhandledRejection', onUnhandled)
  })
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled)
  })

  it('does not search again when a save re-renders the form', async () => {
    const view = renderEditForm()

    // A save: the page re-renders with the form disabled, then again when it finishes, then
    // with the reloaded record.
    view.rerenderSaving(true)
    view.rerenderSaving(false)
    view.rerenderSaving(false)
    await act(() => new Promise(resolve => setTimeout(resolve, 20)))

    // Before 1.0.32 each re-render gave the field new options, the field searched again, and
    // the search before it was cancelled: one uncaught AbortError per relation field per render.
    expect(refetch).not.toHaveBeenCalled()
    expect(unhandled).toEqual([])
  })

  it('drops a search cancelled by a newer one without an uncaught error', async () => {
    // The search select debounces typing by 500ms.
    const view = renderEditForm()
    const input = view.container.querySelector('input#organizationId') as HTMLInputElement

    fireEvent.change(input, { target: { value: 'fi' } })
    await act(() => new Promise(resolve => setTimeout(resolve, 600)))
    fireEvent.change(input, { target: { value: 'fir' } })
    await act(() => new Promise(resolve => setTimeout(resolve, 600)))

    expect(refetch).toHaveBeenCalledTimes(2)
    expect(unhandled).toEqual([])
    view.unmount()
  })
})

describe('withSilentAborts', () => {
  const document = { kind: 'Document', definitions: [] } as any

  function adapterRejectingWith(error: unknown): UseSearchQuery {
    const failingRefetch = () => Promise.reject(error)
    return (() => ({ data: undefined, loading: false, refetch: failingRefetch })) as UseSearchQuery
  }

  it('never settles a refetch that was aborted', async () => {
    const { result } = renderHook(() =>
      withSilentAborts(adapterRejectingWith(abortError()))(document),
    )
    const settled = vi.fn()
    result.current.refetch().then(settled, settled)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(settled).not.toHaveBeenCalled()
  })

  it('still rejects on a real failure', async () => {
    const { result } = renderHook(() =>
      withSilentAborts(adapterRejectingWith(new Error('Network down')))(document),
    )
    await expect(result.current.refetch()).rejects.toThrow('Network down')
  })

  it('keeps refetch stable across renders', () => {
    const stableRefetch = () => Promise.resolve({})
    const outer = (() => ({
      data: undefined,
      loading: false,
      refetch: stableRefetch,
    })) as UseSearchQuery
    const hook = withSilentAborts(outer)
    const { result, rerender } = renderHook(() => hook(document))
    const first = result.current.refetch
    rerender()
    expect(result.current.refetch).toBe(first)
  })
})
