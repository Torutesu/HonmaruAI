import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Palette } from './Palette'

vi.mock('../utils/mentions', () => ({ useMembers: () => [] }))

const changed = 'Search access changed. Run the search again.'
const failed = 'Could not finish the workspace search. Try again.'
const event = (name: string, data: object) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
const complete = (id: string, nextFileCursor: string | null = null) => event('complete', {
  messages: [{ id, channel: 'b:general', body: id, createdAt: '2026-12-01' }],
  files: [{ id, name: `${id}.txt`, scope: 'workspace', snippet: id, updatedAt: '2026-12-01' }],
  records: [{ appId: 'app', rowId: id, tableId: 'table', snippet: id, updatedAt: '2026-12-01' }],
  filesTruncated: Boolean(nextFileCursor),
  filesNextCursor: nextFileCursor,
  stats: { threads: 1, rooms: 1, messages: 1, files: 1, records: 1 },
})

let view: ReactTestRenderer

beforeEach(() => {
  vi.useFakeTimers()
  act(() => {
    view = create(<Palette httpBase="https://example.test" orgId="org" sessionToken="synthetic" cards={[]}
      showSearchProgress onClose={() => {}} onPick={() => {}} />)
  })
})

afterEach(() => {
  act(() => view.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function mockSearch(response: (url: URL, signal: AbortSignal) => Response | Promise<Response>) {
  const searches = vi.fn(response)
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input)
    if (url.pathname === '/channels/search/progress') return searches(url, init.signal!)
    return Response.json({ hits: [{ id: 'decision', title: 'Decision', status: 'pending' }] })
  })
  return searches
}

async function search(query: string) {
  act(() => view.root.findByProps({ role: 'combobox' }).props.onChange({ target: { value: query } }))
  await act(async () => { await vi.advanceTimersByTimeAsync(250) })
}

const status = () => view.root.findByProps({ role: 'status' })
const hitIds = () => view.root.findAllByProps({ role: 'option' }).map(node => node.props.id)
const more = () => view.root.findAllByType('button').find(node => node.props.children === 'More content matches')

it('keeps the latest results and status when an abandoned stream delivers a permission error', async () => {
  let oldStream!: ReadableStreamDefaultController<Uint8Array>
  const outdated = new ReadableStream<Uint8Array>({ start: controller => { oldStream = controller } })
  const searches = mockSearch(url => url.searchParams.get('q') === 'older'
    ? new Response(outdated)
    : new Response(complete('latest')))

  await search('older')
  await search('latest')
  expect(searches.mock.calls[0][1].aborted).toBe(true)
  expect(status().props['data-search-step']).toBe('done')

  await act(async () => {
    oldStream.enqueue(new TextEncoder().encode(event('progress', { step: 'resources' }) + event('error', { message: changed })))
    oldStream.close()
  })

  expect(status().props['data-search-step']).toBe('done')
  expect(hitIds()).toContain('palette-m:latest')
  expect(searches).toHaveBeenCalledTimes(2)
})

it('keeps the latest error message when an abandoned fetch resolves late', async () => {
  let resolveOld!: (response: Response) => void
  const outdated = new Promise<Response>(resolve => { resolveOld = resolve })
  const searches = mockSearch(url => url.searchParams.get('q') === 'older'
    ? outdated
    : new Response(event('error', { message: failed })))

  await search('older')
  await search('latest')
  expect(searches.mock.calls[0][1].aborted).toBe(true)
  expect(status().findByType('span').children).toContain(failed)

  await act(async () => { resolveOld(new Response(complete('older'))) })

  expect(status().props['data-search-step']).toBe('error')
  expect(status().findByType('span').children).toContain(failed)
  expect(hitIds()).not.toContain('palette-m:older')
  expect(searches).toHaveBeenCalledTimes(2)
})

it('clears earlier message and resource hits when the active page fails its final check', async () => {
  const searches = mockSearch(url => {
    if (url.searchParams.has('fileCursor')) return new Response(event('error', { message: failed }))
    return url.searchParams.get('q') === 'NeedleStar'
      ? new Response(complete('retained', 'next-file'))
      : new Response(complete('fresh'))
  })

  await search('NeedleStar')
  expect(hitIds()).toEqual(expect.arrayContaining(['palette-m:retained', 'palette-f:retained', 'palette-r:app:retained', 'palette-p:decision']))
  expect(more()).toBeDefined()

  act(() => more()!.props.onClick())
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })

  expect(status().props['data-search-step']).toBe('error')
  expect(status().findByType('span').children).toContain(failed)
  expect(hitIds().filter(id => /^palette-[mfr]:/.test(id))).toEqual([])
  expect(hitIds()).toContain('palette-p:decision')
  expect(more()).toBeUndefined()
  expect(searches).toHaveBeenCalledTimes(2)

  await search('different query')
  expect(searches).toHaveBeenCalledTimes(3)
  expect(searches.mock.calls[2][0].searchParams.has('fileCursor')).toBe(false)
  expect(status().props['data-search-step']).toBe('done')
  expect(hitIds()).toContain('palette-m:fresh')
})
