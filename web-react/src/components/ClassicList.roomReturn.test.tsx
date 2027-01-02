import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import { ClassicList } from './ClassicList'
import { channelMessageCache, clearMessageCaches } from '../utils/channelMessageCache'
import type { ChannelMessage } from '../types/card'

const channel = 'b:general'
const message = (id: string, second: number, extra: Partial<ChannelMessage> = {}): ChannelMessage => ({
  channel, id, body: id, kind: 'message', authorName: 'Mate', authorRef: null,
  cardId: null, mine: false, createdAt: new Date(second * 1000).toISOString(), ...extra,
})
const history = (...messages: ChannelMessage[]) => Response.json({ messages })
const noop = () => {}
const change = async () => null
const room = (sessionToken: string) => <ClassicList
  key={sessionToken}
  jamStates={{}} userId="reader" orgName="Test" pending={[]} sent={[]} decided={[]}
  businesses={[{ slug: 'general', name: 'General' }]} presence={{}}
  api={{ httpBase: 'https://example.test', orgId: 'org', sessionToken }}
  onOpen={noop} onNudge={noop} onDecide={noop} onSearch={noop} onCompose={noop}
  onTellAI={noop} onImmersive={noop} renderCard={() => null} onWorkspace={noop}
  onCreateChannel={change} onRenameChannel={change} onDeleteChannel={change}
/>

async function inRoom(fetchHistory: (url: string, init: RequestInit) => Promise<Response>, run: (fixture: {
  tree: ReactTestRenderer
  rows: (id: string) => ReturnType<ReactTestRenderer['root']['findAllByProps']>
  visibility: (state: string, at: number) => Promise<void>
  live: (detail: ChannelMessage) => void
}) => Promise<void>, otherFetch: (url: string) => Promise<Response> = async () => new Response(null, { status: 404 })) {
  const location = { hash: '' }
  const window = Object.assign(new EventTarget(), {
    location, history: { state: null, pushState: noop, replaceState: noop },
    matchMedia: (query: string) => Object.assign(new EventTarget(), { matches: query.includes('min-width') }),
  })
  const document = Object.assign(new EventTarget(), { getElementById: () => null, querySelector: () => null, visibilityState: 'visible', hasFocus: () => true })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', document)
  vi.stubGlobal('navigator', { onLine: true })
  vi.stubGlobal('location', location)
  vi.stubGlobal('localStorage', { length: 0, getItem: () => null, setItem: () => {}, removeItem: noop })
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => key === 'list.open' ? 'channel:general' : null, setItem: () => {}, removeItem: noop })
  vi.stubGlobal('requestAnimationFrame', vi.fn())

  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => url.includes('/channels/messages?') ? fetchHistory(url, init) : otherFetch(url))
  const live = (detail: ChannelMessage) => window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail }))
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
  const visibility = async (state: string, at: number) => {
    await act(async () => {
      clock.mockReturnValue(at)
      document.visibilityState = state
      document.dispatchEvent(new Event('visibilitychange'))
    })
  }

  let tree: ReactTestRenderer | undefined
  try {
    await act(async () => { tree = create(room('room-return')) })
    const rows = (id: string) => tree!.root.findAllByProps({ id: 'msg-' + id })
    await run({ tree: tree!, rows, visibility, live })
  } finally {
    if (tree) act(() => tree!.unmount())
    clearMessageCaches()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
}

it('recovers missed Room posts on return while preserving live edits and deletions', async () => {
  const first = message('first', 1)
  const missed = message('missed', 2)
  const removed = message('removed', 3)
  const echo = message('echo', 4)
  const fetchHistory = vi.fn<() => Promise<Response>>().mockResolvedValueOnce(history(first))
  let reply!: (response: Response) => void
  fetchHistory.mockImplementation(() => new Promise<Response>(resolve => { reply = resolve }))
  await inRoom(fetchHistory, async ({ tree, rows, visibility, live }) => {
    expect(fetchHistory).toHaveBeenCalledTimes(1)
    await visibility('hidden', 101_000)
    await visibility('visible', 103_000)
    expect(fetchHistory).toHaveBeenCalledTimes(1)
    await visibility('hidden', 104_000)
    await visibility('visible', 125_000)
    await visibility('visible', 125_001)
    expect(fetchHistory).toHaveBeenCalledTimes(2)
    await act(async () => {
      live({ ...first, body: 'New edit', contentVersion: 1 })
      live({ ...removed, body: '', deleted: true, contentVersion: 1 })
      live(echo)
      reply(history(first, missed, removed, echo))
    })
    expect(rows('echo')).toHaveLength(1)
    expect(rows('first')).toHaveLength(1)
    expect(JSON.stringify(tree!.toJSON())).toContain('New edit')
    expect(rows('missed')).toHaveLength(1)
    expect(rows('removed')).toHaveLength(0)
  })
})

it('keeps a pending first page on wake and drops replies from the previous account', async () => {
  const requests: { signal: AbortSignal; reply: (response: Response) => void }[] = []
  const fetchHistory = (_: string, init: RequestInit) => new Promise<Response>(reply => requests.push({ signal: init.signal!, reply }))
  await inRoom(fetchHistory, async ({ tree, rows, visibility, live }) => {
    const first = requests[0]
    await visibility('hidden', 101_000)
    await visibility('visible', 122_000)
    expect(first.signal.aborted).toBe(false)
    expect(requests).toHaveLength(1)
    await act(async () => first.reply(history(message('initial', 1))))
    await act(async () => live(message('new', 2)))
    expect(rows('initial')).toHaveLength(1)
    expect(rows('new')).toHaveLength(1)
    await visibility('hidden', 123_000)
    await visibility('visible', 144_000)

    await act(async () => tree.update(room('another-account')))
    expect(requests[1].signal.aborted).toBe(true)
    expect(requests).toHaveLength(3)
    await act(async () => {
      requests[2].reply(history(message('current-account', 3)))
      requests[1].reply(history(message('previous-account', 2)))
    })
    expect(rows('current-account')).toHaveLength(1)
    expect(rows('previous-account')).toHaveLength(0)
  })
})

it('keeps history on a failed return and fences older pagination if access is revoked', async () => {
  const first = message('first', 2)
  const fetchNewest = vi.fn<() => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ messages: [first], more: true }))
    .mockRejectedValueOnce(new TypeError('Network disconnected'))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
  let olderSignal: AbortSignal | null | undefined
  let replyOlder!: (response: Response) => void
  const fetchHistory = (url: string, init: RequestInit) => {
    if (!url.includes('before=')) return fetchNewest()
    olderSignal = init.signal
    return new Promise<Response>(resolve => { replyOlder = resolve })
  }
  await inRoom(fetchHistory, async ({ tree, rows, visibility }) => {
    await visibility('hidden', 101_000)
    await visibility('visible', 122_000)
    expect(rows('first')).toHaveLength(1)
    await visibility('hidden', 123_000)
    await visibility('visible', 184_000)
    expect(fetchNewest).toHaveBeenCalledTimes(2)

    const earlier = tree.root.findAllByType('button').find(b => b.children.includes('Earlier messages'))
    act(() => earlier!.props.onClick())
    await visibility('hidden', 185_000)
    await visibility('visible', 206_000)
    expect(olderSignal?.aborted).toBe(true)
    await act(async () => replyOlder(history(message('no-longer-visible', 1))))
    expect(rows('first')).toHaveLength(0)
    expect(rows('no-longer-visible')).toHaveLength(0)
  })
})

it('removes denied replies from Activity and Threads on return, including the remount cache', async () => {
  const cache = channelMessageCache({ httpBase: 'https://example.test', orgId: 'org', sessionToken: 'room-return' })
  const parent = message('root', 1)
  const reply = message('private', 2, { parentId: parent.id })
  cache.threads.remember(channel, parent, [reply], true)
  cache.views.set('activity', [{ message: reply, type: 'reply', unread: false }])
  cache.views.set('threads', [{ parent, replies: [reply], lastReplyAt: reply.createdAt, unread: false }])
  const historyRead = vi.fn<() => Promise<Response>>()
    .mockResolvedValueOnce(history(parent))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
  await inRoom(historyRead, async ({ visibility }) => {
    expect(cache.threads.get(channel, parent.id)?.replies).toEqual([reply])
    await visibility('hidden', 101_000)
    await visibility('visible', 122_000)
    expect(cache.threads.get(channel, parent.id)).toBeUndefined()
    expect(cache.views.get('activity')).toEqual([])
    expect(cache.views.get('threads')).toEqual([])
  })
})

it('keeps a late quote page out of a denied room', async () => {
  const row = message('private', 2, { replyTo: { id: 'before', kind: 'message', authorName: 'Mate', authorRef: null, excerpt: 'hidden', deleted: false } })
  const requests = vi.fn().mockResolvedValueOnce(Response.json({ messages: [row], more: true }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
  let resolve!: (response: Response) => void
  const older = new Promise<Response>(done => { resolve = done })
  await inRoom(url => url.includes('before=') ? older : requests(), async ({ tree, rows, visibility }) => {
    await act(async () => { tree.root.findByProps({ 'data-reply-to': 'before' }).props.onClick() })
    await visibility('hidden', 101_000)
    await visibility('visible', 122_000)
    expect(rows(row.id)).toHaveLength(0)
    await act(async () => resolve(history(message('before', 1))))
    const cache = channelMessageCache({ httpBase: 'https://example.test', orgId: 'org', sessionToken: 'room-return' })
    expect(cache.messages[channel]).toBeUndefined()
    expect(rows(row.id)).toHaveLength(0)
    expect(rows('before')).toHaveLength(0)
  })
})

it('finishes loading unrelated Activity when one room is denied', async () => {
  const denied = message('private', 2, { parentId: 'root' })
  const safe = message('unrelated', 3, { channel: 'b:other' })
  let resolve!: (response: Response) => void
  const pending = new Promise<Response>(done => { resolve = done })
  let deny!: (response: Response) => void
  const requests = vi.fn().mockResolvedValueOnce(history(message('root', 1)))
    .mockReturnValueOnce(new Promise<Response>(done => { deny = done }))
  await inRoom(requests, async ({ tree, visibility }) => {
    await visibility('hidden', 101_000)
    await visibility('visible', 122_000)
    await act(async () => { tree.root.findByProps({ 'data-activity': '1' }).props.onClick() })
    await act(async () => deny(new Response(null, { status: 403 })))
    await act(async () => resolve(Response.json({ items: [denied, safe].map(message => ({ message, type: 'reply', unread: false })) })))
    const cache = channelMessageCache({ httpBase: 'https://example.test', orgId: 'org', sessionToken: 'room-return' })
    expect(cache.views.get<{ message: ChannelMessage }[]>('activity')?.map(item => item.message.id)).toEqual([safe.id])
    expect(tree.root.findAllByProps({ 'data-kind': 'reply' })).toHaveLength(1)
    expect(JSON.stringify(tree.toJSON())).not.toContain('Loading…')
  }, async url => url.includes('/channels/activity?') ? pending : new Response(null, { status: 404 }))
})

it('prepends a late quote page without undoing a full 150-row refresh', async () => {
  const quote = message('quote', 2, { replyTo: { id: 'before', kind: 'message', authorName: 'Mate', authorRef: null, excerpt: 'original', deleted: false } })
  const rows = [quote, ...Array.from({ length: 148 }, (_, i) => message('row' + i, i + 3))]
  const newest = vi.fn().mockResolvedValueOnce(Response.json({ messages: [...rows, message('removed', 151)], more: true }))
    .mockResolvedValueOnce(Response.json({ messages: [...rows, message('missed', 152)], more: true }))
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(done => { finish = done })
  await inRoom(url => url.includes('before=') ? pending : newest(), async ({ tree, rows, visibility }) => {
    await act(async () => { tree.root.findByProps({ 'data-reply-to': 'before' }).props.onClick() })
    await visibility('hidden', 101_000)
    await visibility('visible', 122_000)
    await act(async () => finish(history(message('before', 1))))
    expect(rows('before')).toHaveLength(1)
    expect(rows('missed')).toHaveLength(1)
    expect(rows('removed')).toHaveLength(0)
  })
})

it('ignores a late quote page when the same first row now starts a complete history', async () => {
  const first = message('quote', 2, { replyTo: { id: 'original', kind: 'message', authorName: 'Mate', authorRef: null, excerpt: 'old', deleted: false } })
  const rest = Array.from({ length: 149 }, (_, i) => message('row' + i, i + 3))
  const newest = vi.fn().mockResolvedValueOnce(Response.json({ messages: [first, ...rest], more: true }))
    .mockResolvedValueOnce(Response.json({ messages: [{ ...first, replyTo: { ...first.replyTo, deleted: true } }, ...rest], more: false }))
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(done => { finish = done })
  await inRoom(url => url.includes('before=') ? pending : newest(), async ({ tree, rows, visibility }) => {
    await act(async () => { tree.root.findByProps({ 'data-reply-to': 'original' }).props.onClick() })
    await visibility('hidden', 101_000)
    await visibility('visible', 122_000)
    await act(async () => finish(history(message('original', 1))))
    expect(rows('original')).toHaveLength(0)
  })
})
