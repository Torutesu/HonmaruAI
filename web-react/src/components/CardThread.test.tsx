import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { CardThread } from './CardThread'

vi.mock('../utils/mentions', async (importOriginal) => ({
  ...await importOriginal<typeof import('../utils/mentions')>(),
  useMembers: () => [],
}))
vi.mock('./MentionMenu', () => ({
  useMentionMenu: () => ({ track: () => {}, menu: null }),
}))

function pendingRequest(url: string, options: RequestInit) {
  let complete!: (response: Response) => void
  let reject!: (reason: Error) => void
  const response = new Promise<Response>((resolve, fail) => { complete = resolve; reject = fail })
  return {
    url,
    options,
    response,
    reply: (body: unknown) => complete(Response.json(body)),
    reject,
    get aborted() { return options.signal?.aborted },
  }
}

const requests: ReturnType<typeof pendingRequest>[] = []
let tree: ReactTestRenderer | undefined

beforeEach(() => {
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('fetch', (url: string, options: RequestInit) => {
    const request = pendingRequest(url, options)
    requests.push(request)
    return request.response
  })
})

afterEach(() => {
  act(() => tree?.unmount())
  tree = undefined
  requests.length = 0
  vi.unstubAllGlobals()
})

function show(cardId: string, version = 'initial') {
  act(() => {
    const thread = <CardThread key={cardId} cardId={cardId} version={version} alwaysOpen
      orgId="team:test" sessionToken="test" httpBase="https://example.test" />
    if (tree) tree.update(thread)
    else tree = create(thread)
  })
}

function replyWithThread(offset: number, note: string) {
  requests[offset].reply({ events: [] })
  requests[offset + 1].reply({
    comments: [{ id: note, author: 'reader', body: note, mentions: [], createdAt: '2026-12-18T00:00:00Z' }],
    reactions: [{ emoji: '👍', count: 1, mine: false, names: ['Reader'] }],
  })
}

test('rapid desktop card switches cancel both reads for each abandoned thread', async () => {
  show('first')
  show('second')
  show('third')

  expect(requests.map(({ url }) => new URL(url).pathname)).toEqual([
    '/cards/first/events', '/cards/first/comments',
    '/cards/second/events', '/cards/second/comments',
    '/cards/third/events', '/cards/third/comments',
  ])
  expect(requests.map(({ aborted }) => aborted)).toEqual([true, true, true, true, false, false])
  await act(async () => replyWithThread(4, 'Current card'))
  expect(tree!.root.findByProps({ className: 'thread-comment' }).props.children.props.text).toBe('Current card')

  act(() => tree!.unmount())
  tree = undefined
  expect(requests.slice(4).map(({ aborted }) => aborted)).toEqual([true, true])
})

test('a stale refresh cannot replace a retried thread after a dropped read', async () => {
  show('first')
  show('first', 'refresh')
  expect(requests.map(({ aborted }) => aborted)).toEqual([true, true, false, false])

  await act(async () => requests[2].reject(new TypeError('Connection lost')))
  expect(tree!.root.findAllByProps({ children: 'Connection lost' })).toHaveLength(1)

  show('first', 'retry')
  await act(async () => replyWithThread(4, 'Retried thread'))
  // The mock can deliver a response even after abort, exercising the late-result guard.
  await act(async () => replyWithThread(0, 'Obsolete thread'))
  expect(requests[3].aborted).toBe(true)
  expect(tree!.root.findAllByProps({ children: 'Connection lost' })).toHaveLength(0)
  expect(tree!.root.findByProps({ className: 'thread-comment' }).props.children.props.text).toBe('Retried thread')
})

test('leaving a desktop thread lets pending comment and reaction writes finish', async () => {
  show('first')
  await act(async () => replyWithThread(0, 'Current card'))
  const root = tree!.root
  act(() => root.findByType('textarea').props.onChange({ target: { value: 'New comment' } }))
  act(() => root.findByProps({ className: 'thread-send' }).props.onClick())
  act(() => root.findByProps({ className: 'reaction' }).props.onClick())
  show('second')

  const writes = requests.slice(2, 4)
  expect(writes.map(({ url, options }) => [new URL(url).pathname, options.method])).toEqual([
    ['/cards/first/comments', 'POST'], ['/cards/first/reactions', 'POST'],
  ])
  expect(writes.map(({ aborted }) => aborted)).toEqual([undefined, undefined])
  await act(async () => {
    writes[0].reply({ comment: { id: 'new-comment' } })
    writes[1].reply({ reactions: [] })
  })
})
