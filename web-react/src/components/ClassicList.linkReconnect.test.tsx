import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import { ClassicList } from './ClassicList'
import { ThreadReferenceDialog } from './ThreadReferenceDialog'
import { channelMessageCache, clearMessageCaches } from '../utils/channelMessageCache'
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

it.each(['denied', 'shared', 'offscreen', 'edited', 'deleted', 'allowed', 'missing room', 'second reconnect', 'dismissed', 'unavailable', 'deleted thread', 'thread denied'])('rechecks an older linked reply after reconnect (%s)', async mode => {
  vi.useFakeTimers()
  const parent = message('root', 1)
  const reply = message('older', 2, { parentId: parent.id, alsoChannel: mode === 'shared' })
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
  let deny!: (response: Response) => void
  let finishActivity!: (response: Response) => void
  const pending = new Promise<Response>(done => { deny = done })
  const activity = new Promise<Response>(done => { finishActivity = done })
  let finishPage!: (response: Response) => void
  const page = new Promise<Response>(done => { finishPage = done })
  let retrying = false
  let activityReads = 0
  let pages = 0
  const references = vi.fn().mockResolvedValueOnce(Response.json({ reference: reply }))
    .mockResolvedValueOnce(Response.json({ reference: { ...reply, body: 'updated' } }))
    .mockReturnValueOnce(mode === 'thread denied' ? new Promise<Response>(() => {}) : pending)
    .mockImplementation(() => new Promise<Response>(() => {}))
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('/channels/activity?')) return ++activityReads < 3 ? Response.json({ items: [] }) : activity
    if (url.includes('/channels/messages?')) return retrying ? page : Response.json({ messages: [parent, ...(mode === 'shared' ? [reply] : []), message('unrelated', 3)] })
    if (url.includes('/channels/locate?')) return Response.json({ view: channel, parentId: parent.id, id: reply.id })
    if (url.includes('reference=')) return references()
    if (url.includes('/channels/thread?')) {
      if (url.includes('before=')) return mode === 'offscreen' ? page : Response.json({ parent, replies: [reply], more: false })
      pages++
      if (pages === 3 && mode === 'deleted thread') return Response.json({ message: 'No such thread.' }, { status: 404 })
      if (pages === 3 && mode === 'thread denied') return pending
      const replies = mode === 'shared' ? [message('newer', 4, {
        parentId: parent.id,
        replyTo: { id: reply.id, kind: reply.kind, authorName: reply.authorName, authorRef: null, excerpt: reply.body, deleted: false, source: { channel, body: reply.body, fileName: null } },
      })] : []
      return Response.json({ parent, replies, more: true, nextCursor: 'earlier' })
    }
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
    expect(activityReads).toBe(3)
    if (mode === 'deleted thread') {
      expect(tree!.root.findAllByProps({ id: 'msg-unrelated' })).toHaveLength(1)
      expect(tree!.root.findAllByProps({ id: 'msg-thread-root' })).toHaveLength(0)
      return
    }
    if (mode === 'shared') {
      const cache = channelMessageCache({ httpBase: 'https://example.test', orgId: 'org', sessionToken: 'linked' })
      const emit = (update: ChannelMessage) => act(async () => {
        window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: update }))
      })
      await emit({ ...reply, body: 'shared edit', contentVersion: 2 })
      expect(cache.messages[channel].find(row => row.id === reply.id)?.body).toBe('shared edit')
      expect(cache.threads.get(channel, parent.id)?.replies.map(row => row.id)).toEqual(['newer'])
      expect(tree!.root.findByType(ThreadReferenceDialog).props.message).toBeUndefined()
      const quote = () => tree!.root.findByProps({ 'data-reply-to': reply.id })
      expect(quote().findAll(node => node.children.includes('shared edit'))).not.toHaveLength(0)
      act(() => tree!.root.findByType(ThreadReferenceDialog).props.onClose())
      await emit({ ...reply, body: 'latest ||hidden||', contentVersion: 3 })
      await emit({ ...reply, body: 'outdated', contentVersion: 2 })
      const saved = () => cache.threads.get(channel, parent.id)?.replies[0]?.replyTo
      expect(saved()?.excerpt).toBe('latest ████')
      expect(saved()?.source).toBeUndefined()
      expect(quote().findAllByProps({ className: 'slk-reply-spoiler' })).toHaveLength(1)
      await emit({ ...reply, body: '', deleted: true, contentVersion: 4 })
      await emit({ ...reply, body: 'outdated', contentVersion: 3 })
      expect(saved()?.deleted).toBe(true)
      expect(quote().type).toBe('div')
      await act(async () => { tree!.root.findByProps({ 'data-activity': '1' }).props.onClick() })
      await emit({ ...parent, body: '', deleted: true, replyCount: 0 })
      expect(cache.messages[channel].map(row => row.id)).toEqual(['unrelated'])
      return
    }
    if (mode === 'offscreen') {
      act(() => tree!.root.findByType(ThreadReferenceDialog).props.onClose())
      await act(async () => tree!.root.findAllByType('button').find(b => b.children.includes('Load older replies'))!.props.onClick())
      await act(async () => { tree!.root.findByProps({ 'data-activity': '1' }).props.onClick() })
      await act(async () => {
        window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: { ...reply, deleted: true, body: '', contentVersion: 2 } }))
        finishPage(Response.json({ parent, replies: [reply], more: false }))
      })
      const cache = channelMessageCache({ httpBase: 'https://example.test', orgId: 'org', sessionToken: 'linked' })
      expect(cache.threads.get(channel, parent.id)).toMatchObject({ replies: [], more: false })
      return
    }
    if (mode === 'dismissed') act(() => tree!.root.findByType(ThreadReferenceDialog).props.onClose())
    if (mode === 'unavailable') await act(async () => deny(new Response(null, { status: 503 })))
    if (mode === 'second reconnect' || mode === 'thread denied') {
      await reconnect()
      expect(references).toHaveBeenCalledTimes(4)
    }
    if (['edited', 'allowed', 'dismissed', 'unavailable'].includes(mode)) await act(async () => {
      window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: { ...reply, body: 'private edit', contentVersion: 2 } }))
    })
    expect(JSON.stringify(tree!.toJSON())).not.toContain('private edit')
    if (mode === 'unavailable' || mode === 'dismissed') {
      const cache = channelMessageCache({ httpBase: 'https://example.test', orgId: 'org', sessionToken: 'linked' })
      expect(cache.threads.get(channel, parent.id)?.replies).toEqual([])
      if (mode === 'unavailable') act(() => tree!.root.findByType(ThreadReferenceDialog).props.onClose())
      await act(async () => tree!.root.findAllByType('button').find(b => b.children.includes('Load older replies'))!.props.onClick())
      expect(tree!.root.findAllByProps({ id: 'msg-older' })).toHaveLength(1)
      expect(JSON.stringify(tree!.toJSON())).not.toContain('private edit')
      await act(async () => {
        window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: { ...reply, body: 'verified edit', contentVersion: 3 } }))
      })
      expect(JSON.stringify(tree!.toJSON())).toContain('verified edit')
      await act(async () => {
        window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: { ...reply, deleted: true, body: '', contentVersion: 4 } }))
      })
      expect(tree!.root.findAllByProps({ id: 'msg-older' })).toHaveLength(0)
      return
    }
    if (mode === 'deleted') {
      await act(async () => deny(Response.json({ message: 'No such message.' }, { status: 404 })))
      expect(tree!.root.findAllByProps({ id: 'msg-unrelated' })).toHaveLength(1)
      expect(tree!.root.findByType(ThreadReferenceDialog).props.failed).toBe(true)
      return
    }
    if (mode === 'allowed') {
      await act(async () => deny(Response.json({ reference: reply })))
      expect(tree!.root.findByType(ThreadReferenceDialog).props.message.body).toBe('private edit')
      return
    }
    await act(async () => deny(mode === 'missing room'
      ? Response.json({ message: 'No such channel.' }, { status: 404 })
      : new Response(null, { status: 403 })))
    if (mode === 'second reconnect') await act(async () => {
      window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: { ...reply, body: 'private edit', contentVersion: 2 } }))
    })
    expect(tree!.root.findAllByProps({ id: 'msg-unrelated' })).toHaveLength(0)
    await act(async () => finishActivity(Response.json({ items: [{ type: 'reply', unread: false, message: reply }] })))
    const cache = channelMessageCache({ httpBase: 'https://example.test', orgId: 'org', sessionToken: 'linked' })
    expect(cache.threads.get(channel, parent.id)).toBeUndefined()
    expect(cache.views.get('activity')).toEqual([])
    expect(tree!.root.findAllByType(ThreadReferenceDialog)).toHaveLength(0)
    expect(JSON.stringify(tree!.toJSON())).not.toContain('private edit')
    expect(JSON.stringify(tree!.toJSON())).not.toContain('"updated"')
    expect(tree!.root.findAllByProps({ id: 'msg-thread-root' })).toHaveLength(0)
    if (mode === 'denied') {
      retrying = true
      references.mockReset().mockResolvedValueOnce(Response.json({ reference: reply }))
      await act(async () => { window.dispatchEvent(new CustomEvent('honmaru:open-message-id', { detail: reply.id })) })
      await act(async () => { await vi.advanceTimersByTimeAsync(20) })
      await act(async () => {
        window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: { ...parent, body: 'verified starter', contentVersion: 2 } }))
        window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: message('blocked', 3) }))
      })
      expect(cache.threads.get(channel, parent.id)?.parent.body).toBe('verified starter')
      expect(cache.threads.isRevoked(channel)).toBe(true)
      expect(tree!.root.findAllByProps({ id: 'msg-blocked' })).toHaveLength(0)
      await act(async () => finishPage(Response.json({ messages: [parent, message('unrelated', 3)] })))
      expect(JSON.stringify(tree!.toJSON())).toContain('verified starter')
      expect(tree!.root.findAllByProps({ id: 'msg-unrelated' })).toHaveLength(1)
      await act(async () => {
        window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: message('next', 4, { parentId: parent.id }) }))
      })
      expect(tree!.root.findAllByProps({ id: 'msg-next' })).toHaveLength(1)
      return
    }
    await act(async () => { tree!.root.findByProps({ 'data-activity': '1' }).props.onClick() })
    expect(tree!.root.findAllByProps({ 'data-kind': 'reply' })).toHaveLength(0)
  } finally {
    if (tree) act(() => tree!.unmount())
    clearMessageCaches()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
