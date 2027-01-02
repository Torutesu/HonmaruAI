import { afterEach, expect, test, vi } from 'vitest'
import { harnessApi } from './harness'

afterEach(() => vi.unstubAllGlobals())

test('only label consumers opt in, with full rows accepted from an older worker', async () => {
  const table = { id: 'customers', columns: [{ id: 'name' }] }
  const label = { id: 'one', values: { name: 'Acme' }, updatedAt: '2026-12-28' }
  const full = { table, rows: [{ ...label, values: { ...label.values, notes: 'Full record' } }] }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ table, labelRows: [label] }))
    .mockResolvedValueOnce(Response.json(full))
    .mockResolvedValueOnce(Response.json(full))
  vi.stubGlobal('fetch', fetch)
  const api = harnessApi('https://example.test', 'team:one', 'test-session')

  expect(await api.entityRows('customers', { columnId: 'name' })).toEqual({ table, rows: [label] })
  expect(await api.entityRows('customers', { columnId: 'name' })).toEqual(full)
  expect(await api.entityRows('customers')).toEqual(full)
  const queries = fetch.mock.calls.map(([url]) => Object.fromEntries(new URL(url).searchParams))
  expect(queries).toEqual([
    { orgId: 'team:one', limit: '5000', projection: 'relation-labels', labelColumn: 'name' },
    { orgId: 'team:one', limit: '5000', projection: 'relation-labels', labelColumn: 'name' },
    { orgId: 'team:one', limit: '5000' },
  ])
})

test('a truncated response fails and a retry makes a fresh label request', async () => {
  const table = { id: 'customers' }
  const labelRows = [{ id: 'one', values: { name: 'New label' }, updatedAt: '2026-12-28' }]
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response('{"labelRows": ['))
    .mockResolvedValueOnce(Response.json({ table, labelRows }))
  vi.stubGlobal('fetch', fetch)
  const api = harnessApi('https://example.test', 'team:one', 'test-session')
  await expect(api.entityRows('customers', { columnId: 'name' })).rejects.toThrow('Invalid linked-record response')
  await expect(api.entityRows('customers', { columnId: 'name' })).resolves.toEqual({ table, rows: labelRows })
  expect(fetch).toHaveBeenCalledTimes(2)
})
