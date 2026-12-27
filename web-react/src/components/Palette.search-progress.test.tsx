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
const retry = () => view.root.findAllByType('button').find(node => node.props.children === 'Retry')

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

it('ignores early closure from abandoned pagination after the query changes', async () => {
  let oldPage!: ReadableStreamDefaultController<Uint8Array>
  const truncated = new ReadableStream<Uint8Array>({ start: controller => { oldPage = controller } })
  const searches = mockSearch(url => {
    if (url.searchParams.has('fileCursor')) return new Response(truncated)
    return url.searchParams.get('q') === 'older'
      ? new Response(complete('older', 'next-file'))
      : new Response(complete('latest'))
  })

  await search('older')
  act(() => more()!.props.onClick())
  await act(async () => { await vi.advanceTimersByTimeAsync(250) })
  expect(hitIds()).toContain('palette-m:older')

  await search('latest')
  expect(searches.mock.calls[1][1].aborted).toBe(true)
  await act(async () => {
    oldPage.enqueue(new TextEncoder().encode(event('progress', { step: 'resources' })))
    oldPage.close()
  })

  expect(status().props['data-search-step']).toBe('done')
  expect(hitIds()).toContain('palette-m:latest')
  expect(hitIds()).not.toContain('palette-m:older')
  expect(searches).toHaveBeenCalledTimes(3)
})

it.each([
  ['an explicit error', event('error', { message: failed })],
  ['a truncated frame', 'event: complete\ndata: {"messages":'],
  ['EOF after progress', event('progress', { step: 'resources' })],
])('lets the user retry the same query after %s on a resource page', async (_, response) => {
  let attempt = 0
  const searches = mockSearch(url => {
    attempt += 1
    return url.searchParams.has('fileCursor') || attempt === 3
      ? new Response(response)
      : new Response(complete('authorized', 'next-file'))
  })

  await search('NeedleStar')
  act(() => more()!.props.onClick())
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  expect(hitIds()).not.toContain('palette-m:authorized')
  expect(searches).toHaveBeenCalledTimes(2)
  expect(retry()).toBeDefined()

  act(() => retry()!.props.onClick())
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })

  expect(searches).toHaveBeenCalledTimes(3)
  expect(status().props['data-search-step']).toBe('error')
  expect(retry()).toBeDefined()

  act(() => retry()!.props.onClick())
  await act(async () => { await vi.advanceTimersByTimeAsync(250) })

  expect(searches).toHaveBeenCalledTimes(4)
  for (const [url] of searches.mock.calls.slice(2)) {
    expect(url.searchParams.get('q')).toBe('NeedleStar')
    expect(url.searchParams.has('fileCursor')).toBe(false)
  }
  expect(status().props['data-search-step']).toBe('done')
  expect(hitIds()).toContain('palette-m:authorized')
  expect(retry()).toBeUndefined()
})

it('recovers on manual retry when the initial stream closes after progress', async () => {
  let attempt = 0
  const searches = mockSearch(() => new Response(++attempt === 1
    ? event('progress', { step: 'resources' })
    : complete('recovered')))

  await search('NeedleStar')
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })

  expect(status().props['data-search-step']).toBe('error')
  expect(status().findByType('span').children).toContain(failed)
  expect(retry()).toBeDefined()
  expect(searches).toHaveBeenCalledTimes(1)

  act(() => retry()!.props.onClick())
  await act(async () => { await vi.advanceTimersByTimeAsync(250) })

  expect(searches).toHaveBeenCalledTimes(2)
  expect(searches.mock.calls[1][0].searchParams.get('q')).toBe('NeedleStar')
  expect(status().props['data-search-step']).toBe('done')
  expect(hitIds()).toContain('palette-m:recovered')
})

it.each([
  ['complete', complete('buffered').trimEnd(), 'done'],
  ['error', event('error', { message: failed }).trimEnd(), 'error'],
])('accepts a buffered %s event without a trailing separator', async (_, terminal, step) => {
  const searches = mockSearch(() => new Response(event('progress', { step: 'resources' }) + terminal))

  await search('NeedleStar')

  expect(status().props['data-search-step']).toBe(step)
  if (step === 'done') {
    expect(hitIds()).toContain('palette-m:buffered')
    expect(retry()).toBeUndefined()
  } else {
    expect(status().findByType('span').children).toContain(failed)
    expect(retry()).toBeDefined()
  }
  expect(searches).toHaveBeenCalledTimes(1)
})

it('aborts an unfinished search when the palette unmounts', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const response = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller
      controller.enqueue(new TextEncoder().encode(event('progress', { step: 'resources' })))
    },
  })
  const searches = mockSearch(() => new Response(response))

  await search('NeedleStar')
  expect(status().props['data-search-step']).toBe('resources')
  act(() => view.unmount())
  expect(searches.mock.calls[0][1].aborted).toBe(true)
  await act(async () => {
    stream.close()
    await vi.advanceTimersByTimeAsync(30_000)
  })

  expect(searches).toHaveBeenCalledTimes(1)
})

it('offers Retry after 30 seconds without frames and still accepts a long valid result', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const encoder = new TextEncoder()
  const response = new ReadableStream<Uint8Array>({ start: controller => { stream = controller } })
  const searches = mockSearch(() => new Response(response))

  await search('NeedleStar')
  await act(async () => { await vi.advanceTimersByTimeAsync(29_000) })
  expect(retry()).toBeUndefined()
  await act(async () => { stream.enqueue(encoder.encode(event('progress', { step: 'resources' }))) })
  await act(async () => { await vi.advanceTimersByTimeAsync(29_999) })
  expect(retry()).toBeUndefined()
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
  expect(retry()).toBeDefined()
  expect(status().props['data-search-step']).toBe('resources')

  await act(async () => { stream.enqueue(encoder.encode(event('progress', { step: 'resources' }))) })
  expect(retry()).toBeUndefined()
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
  expect(retry()).toBeDefined()
  expect(searches.mock.calls[0][1].aborted).toBe(false)
  expect(searches).toHaveBeenCalledTimes(1)
  await act(async () => {
    stream.enqueue(encoder.encode(complete('slow-but-valid')))
    stream.close()
  })
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  expect(status().props['data-search-step']).toBe('done')
  expect(hitIds()).toContain('palette-m:slow-but-valid')
  expect(retry()).toBeUndefined()
  expect(searches).toHaveBeenCalledTimes(1)
})

it('retries silent pagination on request and clears its earlier hits and cursor', async () => {
  let oldPage!: ReadableStreamDefaultController<Uint8Array>
  const encoder = new TextEncoder()
  const stalled = new ReadableStream<Uint8Array>({
    start(controller) {
      oldPage = controller
      controller.enqueue(encoder.encode(event('progress', { step: 'resources' })))
    },
  })
  let attempt = 0
  const searches = mockSearch(url => {
    attempt += 1
    if (url.searchParams.has('fileCursor')) return new Response(stalled)
    return new Response(attempt === 1 ? complete('older', 'next-file') : complete('fresh'))
  })

  await search('NeedleStar')
  act(() => more()!.props.onClick())
  await act(async () => { await vi.advanceTimersByTimeAsync(30_250) })
  expect(retry()).toBeDefined()
  expect(hitIds()).toContain('palette-m:older')
  expect(searches).toHaveBeenCalledTimes(2)
  expect(searches.mock.calls[1][1].aborted).toBe(false)

  act(() => retry()!.props.onClick())
  expect(searches.mock.calls[1][1].aborted).toBe(true)
  expect(hitIds().filter(id => /^palette-[mfr]:/.test(id))).toEqual([])
  expect(hitIds()).toContain('palette-p:decision')
  expect(retry()).toBeUndefined()

  await act(async () => { await vi.advanceTimersByTimeAsync(250) })
  expect(searches).toHaveBeenCalledTimes(3)
  expect(searches.mock.calls[2][0].searchParams.get('q')).toBe('NeedleStar')
  expect(searches.mock.calls[2][0].searchParams.has('fileCursor')).toBe(false)
  await act(async () => {
    oldPage.enqueue(encoder.encode(complete('abandoned')))
    oldPage.close()
  })
  expect(status().props['data-search-step']).toBe('done')
  expect(hitIds().filter(id => /^palette-m:/.test(id))).toEqual(['palette-m:fresh'])
})
