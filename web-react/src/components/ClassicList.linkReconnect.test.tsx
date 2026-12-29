import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import { ClassicList } from './ClassicList'
import { clearMessageCaches } from '../utils/channelMessageCache'
import type { ChannelMessage } from '../types/card'

const channel = 'b:general'
const message = (id: string, second: number, extra: Partial<ChannelMessage> = {}): ChannelMessage => ({
  channel, id, body: id, kind: 'message', authorName: 'Mate', authorRef: null,
  cardId: null, mine: false, createdAt: new Date(second * 1000).toISOString(), ...extra,
})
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

vi.mock('./Dialog', () => ({ Dialog: ({ children }: React.PropsWithChildren) => <>{children}</> }))

it('rechecks an older linked reply after reconnect and closes it on denial', async () => {
  vi.useFakeTimers()
  const parent = message('root', 1)
  const reply = message('older', 2, { parentId: parent.id })
  const location = { hash: '' }
  const window = Object.assign(new EventTarget(), {
    location, history: { state: null, pushState: noop, replaceState: noop },
    matchMedia: (query: string) => Object.assign(new EventTarget(), { matches: query.includes('min-width') }),
  })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', Object.assign(new EventTarget(), { querySelector: () => null, visibilityState: 'visible', hasFocus: () => true }))
  vi.stubGlobal('navigator', { onLine: true })
  vi.stubGlobal('location', location)
  vi.stubGlobal('localStorage', { length: 0, getItem: () => null, setItem: () => {} })
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => key === 'list.open' ? 'channel:general' : null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal('CSS', { escape: (value: string) => value })
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 1))
  vi.stubGlobal('cancelAnimationFrame', clearTimeout)
  const references = vi.fn().mockResolvedValueOnce(Response.json({ reference: reply }))
    .mockResolvedValueOnce(Response.json({ reference: { ...reply, body: 'updated' } }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('/channels/messages?')) return Response.json({ messages: [parent] })
    if (url.includes('/channels/locate?')) return Response.json({ view: channel, parentId: parent.id, id: reply.id })
    if (url.includes('reference=')) return references()
    if (url.includes('/channels/thread?')) return Response.json({ parent, replies: [], more: true, nextCursor: 'earlier' })
    return new Response(null, { status: 404 })
  })
  const reconnect = () => act(async () => {
    window.dispatchEvent(new Event('honmaru:resync'))
    await vi.advanceTimersByTimeAsync(350)
  })
  let tree: ReactTestRenderer | undefined
  try {
    await act(async () => { tree = create(room('linked')) })
    await act(async () => { window.dispatchEvent(new CustomEvent('honmaru:open-message-id', { detail: reply.id })) })
    await act(async () => { await vi.advanceTimersByTimeAsync(20) })
    expect(references).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(tree!.toJSON())).toContain('"older"')
    await reconnect()
    expect(references).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(tree!.toJSON())).toContain('"updated"')
    await reconnect()
    expect(references).toHaveBeenCalledTimes(3)
    expect(JSON.stringify(tree!.toJSON())).not.toContain('"updated"')
    expect(tree!.root.findAllByProps({ id: 'msg-thread-root' })).toHaveLength(0)
  } finally {
    if (tree) act(() => tree!.unmount())
    clearMessageCaches()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
