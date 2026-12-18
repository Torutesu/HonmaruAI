import { act, create } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import { mergeInboxRows, useReplyInboxUpdates } from './replyInboxUpdates'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

it('refreshes only the affected thread, and skips inbox requests for other replies', async () => {
  vi.useFakeTimers()
  const window = new EventTarget()
  vi.stubGlobal('window', window)
  const api = { httpBase: 'https://api.example', orgId: 'team:a', sessionToken: 'token' }
  const loadActivity = vi.fn()
  const loadThreads = vi.fn()
  const result = { thread: { parent: { id: 'root' }, replies: [{ id: 'reply' }], lastReplyAt: '2026-12-18' }, items: [{ key: 'm:reply' }] }
  const unrelated = { parent: { id: 'unrelated' }, replies: [{ id: 'other' }], lastReplyAt: '2026-12-17' }
  let threads = [{ parent: { id: 'root' }, replies: [], lastReplyAt: '2026-12-16' }, unrelated]
  const apply = (parentId: string) => ({ thread }: typeof result) => {
    threads = mergeInboxRows(threads, [thread], item => item.parent.id === parentId, item => item.lastReplyAt, 30)
  }
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => result })
  vi.stubGlobal('fetch', fetch)
  function Inbox() {
    useReplyInboxUpdates({ api, fullReads: new Set(), myRef: () => 'me', knowsReply: () => false, prepareUpdate: apply, loadActivity, loadThreads })
    return null
  }
  const tree = create(<Inbox />)
  await act(async () => {})
  try {
    const event = (name: string, detail: unknown) => window.dispatchEvent(new CustomEvent('honmaru:' + name, { detail }))
    const reply = (parentId: string) => ({ id: 'reply', channel: 'b:room', parentId, inboxScoped: true, body: 'Coffee?', mine: false })
    await act(async () => {
      event('channel-message', reply('unrelated'))
      event('channel-message', reply('root'))
      event('channel-message', { ...reply('root'), parentId: null, body: '@Me original message' })
      for (let i = 0; i < 10; i++) event('channel-inbox-changed', { orgId: api.orgId, channel: 'b:room', parentId: 'root' })
      event('channel-inbox-changed', { orgId: 'team:b', channel: 'b:room', parentId: 'unrelated' })
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(loadActivity).not.toHaveBeenCalled()
    expect(loadThreads).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0][0]).toContain('/channels/inbox-thread?orgId=team%3Aa&channel=b%3Aroom&parentId=root')
    expect(threads).toEqual([result.thread, unrelated])
  } finally { act(() => tree.unmount()) }
})

it.each([
  ['edited', { editedAt: '2026-12-18T12:00:00Z' }],
  ['deleted', { deleted: true }],
])('ignores a pending mention snapshot after the reply is %s', async (_, change) => {
  vi.useFakeTimers()
  const window = new EventTarget()
  vi.stubGlobal('window', window)
  const api = { httpBase: 'https://api.example', orgId: 'team:a', sessionToken: 'token' }
  const stale = { items: [{ key: 'm:reply', unread: true }] }
  const fresh = { items: [] }
  const response = (data: typeof stale) => ({ ok: true, json: async () => data })
  let resolveFirst!: (value: ReturnType<typeof response>) => void
  const fetch = vi.fn()
    .mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve }))
    .mockResolvedValueOnce(response(fresh))
  vi.stubGlobal('fetch', fetch)
  const apply = vi.fn()
  const loadActivity = vi.fn()
  const loadThreads = vi.fn()
  function Inbox() {
    useReplyInboxUpdates({
      api, fullReads: new Set(), myRef: () => 'me', knowsReply: () => false,
      prepareUpdate: () => apply, loadActivity, loadThreads,
    })
    return null
  }
  const tree = create(<Inbox />)
  await act(async () => {})
  try {
    const thread = { orgId: api.orgId, channel: 'b:room', parentId: 'root' }
    await act(async () => {
      window.dispatchEvent(new CustomEvent('honmaru:channel-inbox-changed', { detail: thread }))
      await vi.advanceTimersByTimeAsync(400)
    })
    expect(fetch).toHaveBeenCalledOnce()
    await act(async () => {
      window.dispatchEvent(new CustomEvent('honmaru:channel-message', {
        detail: { ...thread, id: 'reply', inboxScoped: true, ...change },
      }))
      resolveFirst(response(stale))
    })
    expect(apply).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(apply).toHaveBeenCalledExactlyOnceWith(fresh)
    expect(loadActivity).not.toHaveBeenCalled()
    expect(loadThreads).not.toHaveBeenCalled()
  } finally { act(() => tree.unmount()) }
})
