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
}) => Promise<void>) {
  const location = { hash: '' }
  const window = Object.assign(new EventTarget(), {
    location, history: { state: null },
    matchMedia: (query: string) => Object.assign(new EventTarget(), { matches: query.includes('min-width') }),
  })
  const document = Object.assign(new EventTarget(), { querySelector: () => null, visibilityState: 'visible', hasFocus: () => true })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', document)
  vi.stubGlobal('navigator', { onLine: true })
  vi.stubGlobal('location', location)
  vi.stubGlobal('localStorage', { length: 0, getItem: () => null, setItem: () => {} })
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => key === 'list.open' ? 'channel:general' : null, setItem: () => {} })
  vi.stubGlobal('requestAnimationFrame', vi.fn())

  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => url.includes('/channels/messages?') ? fetchHistory(url, init) : new Response(null, { status: 404 }))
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

it('supersedes a pre-sleep snapshot and drops replies from the previous account', async () => {
  const requests: { signal: AbortSignal; reply: (response: Response) => void }[] = []
  const fetchHistory = (_: string, init: RequestInit) => new Promise<Response>(reply => requests.push({ signal: init.signal!, reply }))
  await inRoom(fetchHistory, async ({ tree, rows, visibility }) => {
    const first = requests[0]
    await visibility('hidden', 101_000)
    await visibility('visible', 122_000)
    expect(first.signal.aborted).toBe(true)
    expect(requests).toHaveLength(2)
    await act(async () => first.reply(history(message('stale', 1))))
    expect(rows('stale')).toHaveLength(0)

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
