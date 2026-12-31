import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import { ClassicList } from './ClassicList'
import { channelMessageCache, clearMessageCaches } from '../utils/channelMessageCache'

const api = { httpBase: 'https://example.test', orgId: 'org', sessionToken: 'session' }
const nextAccount = { ...api, sessionToken: 'next-session' }
const nextWorkspace = { ...nextAccount, orgId: 'other-org' }
const channel = 'b:general'
const row = (n: number, body = `Reply ${n}`) => ({ id: `r${n}`, parentId: 'root', body, channel, kind: 'message', createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, n)).toISOString() })
const parent = { ...row(0, 'Starter'), id: 'root', parentId: null, replyCount: 4 }
const otherParent = { ...parent, id: 'other-root', body: 'Another starter' }
const page = (replies: ReturnType<typeof row>[], nextCursor: string | null = null, starter = parent) => Response.json({ parent: starter, replies, more: Boolean(nextCursor), nextCursor })
const previewEdit = { ...row(5, 'Edit on first page'), contentVersion: 2 }
const retryEdit = { ...row(5, 'Edit on retry'), contentVersion: 3 }

it.each(['complete', 'retry', 'denied', 'clear', 'resync', 'resync denied', 'live-delete', 'account-write', 'workspace-switch', 'reopen', 'edited preview retry', 'edited preview send'] as const)('handles thread refresh and read state during %s', async (outcome) => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(row(4).createdAt))
  const saved = new Map<string, string>()
  const storage = {
    get length() { return saved.size },
    key: (i: number) => [...saved.keys()][i] ?? null,
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  }
  const location = { hash: '' }
  const window = Object.assign(new EventTarget(), {
    location, history: { state: null, pushState() {}, go() {} },
    matchMedia: (query: string) => Object.assign(new EventTarget(), { matches: query.includes('min-width') }),
  })
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('sessionStorage', { ...storage, getItem: (key: string) => key === 'list.open' ? 'channel:general' : null })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', Object.assign(new EventTarget(), { querySelector: () => null, visibilityState: 'visible', hasFocus: () => true }))
  vi.stubGlobal('location', location)
  vi.stubGlobal('requestAnimationFrame', vi.fn())

  let finishHistory!: (res: Response) => void
  let finishReceipt!: (res: Response) => void
  let finishSend!: (res: Response) => void
  let latestReads = 0
  let olderReads = 0
  const markRead = vi.fn()
  const receipts: Array<{ token: string | null; thread: string }> = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const host = new URL(url)
    const token = new Headers(init?.headers).get('x-session-token')
    const otherWorkspace = host.searchParams.get('orgId') === nextWorkspace.orgId
    if (host.pathname === '/channels/messages') {
      if (init?.method === 'POST') return new Promise<Response>(resolve => { finishSend = resolve })
      return Response.json({ messages: [otherWorkspace ? otherParent : parent], more: false })
    }
    if (host.pathname === '/channels/thread') {
      if (otherWorkspace) return page([{ ...row(8), parentId: otherParent.id }], null, otherParent)
      if (token === nextAccount.sessionToken) return page([row(7)])
      if (host.searchParams.has('before')) {
        olderReads++
        return new Promise<Response>(resolve => { finishHistory = resolve })
      }
      if (++latestReads === 1) return page([row(1), row(2), row(3), row(4)], 'older')
      if (latestReads === 2) {
        const newest = outcome === 'edited preview send' ? { ...previewEdit, mine: true } : outcome === 'edited preview retry' ? previewEdit : row(5)
        return page([row(3), row(4), newest], 'history')
      }
      if (outcome === 'edited preview retry') return page([row(3), row(4), retryEdit], 'retry-history')
      return page([row(2, 'Missed edit'), row(3), row(4), row(5)])
    }
    if (host.pathname === '/channels/read' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      if (body.thread) {
        markRead(body.at)
        receipts.push({ token, thread: body.thread })
        if (outcome === 'account-write' && token === api.sessionToken) return new Promise<Response>(resolve => { finishReceipt = resolve })
      }
      return Response.json({ lastReadAt: body.at })
    }
    return new Response(null, { status: 404 })
  }))

  let tree: ReactTestRenderer | undefined
  try {
    const noOp = () => {}
    const changeChannel = async () => null
    const list = (connection = api) => <ClassicList
        jamStates={{}} userId={connection.sessionToken === api.sessionToken ? 'reader' : 'next-reader'} orgName="Test" pending={[]} sent={[]} decided={[]}
        businesses={[{ slug: 'general', name: 'General' }]} presence={{}} api={connection}
        onOpen={noOp} onNudge={noOp} onDecide={noOp} onSearch={noOp} onCompose={noOp}
        onTellAI={noOp} onImmersive={noOp} renderCard={() => null} onWorkspace={noOp}
        onCreateChannel={changeChannel} onRenameChannel={changeChannel} onDeleteChannel={changeChannel}
      />
    await act(async () => { tree = create(list()) })
    const root = tree!.root
    const threadBox = () => root.findAllByType('textarea').find(box => box.props['aria-label'] === 'Reply in thread')
    const drawn = (n: number) => root.findAllByProps({ id: `msg-r${n}` }).length > 0
    const open = () => root.findByProps({ className: 'slk-thread-link' }).props.onClick()
    const close = () => root.findByProps({ className: 'slk-pane-close' }).props.onClick()
    await act(async () => open())
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    if (outcome === 'account-write') {
      expect(receipts.map(receipt => receipt.token)).toEqual([api.sessionToken])
      await act(async () => tree!.update(list(nextAccount)))
      expect(threadBox()).toBeUndefined()
      await act(async () => open())
      expect(drawn(4)).toBe(false)
      expect(drawn(7)).toBe(true)
      expect(receipts.map(receipt => receipt.token)).toEqual([api.sessionToken, nextAccount.sessionToken])
      await act(async () => finishReceipt(Response.json({ lastReadAt: row(4).createdAt })))
      expect(receipts).toHaveLength(2)
      return
    }
    markRead.mockClear()
    if (outcome === 'edited preview send') {
      act(() => threadBox()!.props.onChange({ target: { value: 'Originally sent text' }, nativeEvent: { inputType: 'insertText' } }))
      await act(async () => root.findByProps({ className: 'slk-composer thread' }).props.onSubmit({ preventDefault() {} }))
    }
    act(() => threadBox()!.props.onChange({ target: { value: 'Draft survives reconnect' }, nativeEvent: { inputType: 'insertText' } }))
    await act(async () => { window.dispatchEvent(new Event('honmaru:resync')); await vi.advanceTimersByTimeAsync(1000) })
    expect(drawn(5)).toBe(true)
    expect(drawn(1)).toBe(true)
    expect(threadBox()?.props.value).toBe('Draft survives reconnect')
    expect(markRead).not.toHaveBeenCalled()
    const cache = channelMessageCache(api).threads
    expect(cache.get(channel, 'root')?.replies.at(-1)?.id).toBe('r4')
    expect(cache.fresh(channel, 'root')).toBe(false)

    if (outcome === 'edited preview send') {
      const original = { ...row(5, 'Originally sent text'), contentVersion: 1, mine: true }
      expect(JSON.stringify(tree!.toJSON()).includes(previewEdit.body)).toBe(true)
      await act(async () => finishSend(Response.json({ message: original })))
      await act(async () => finishHistory(new Response(null, { status: 500 })))
      expect(JSON.stringify(tree!.toJSON()).includes(previewEdit.body)).toBe(true)
      expect(cache.get(channel, 'root')?.replies.at(-1)?.contentVersion).toBe(previewEdit.contentVersion)
      expect(threadBox()?.props.value).toBe('Draft survives reconnect')
      expect(markRead).not.toHaveBeenCalled()
      return
    }
    if (outcome === 'edited preview retry') {
      const messageText = () => JSON.stringify(tree!.toJSON())
      const delayedCopy = { ...row(5, 'Older live copy'), contentVersion: 1 }
      const receiveDelayedCopy = () => window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: delayedCopy }))
      expect(messageText().includes(previewEdit.body)).toBe(true)
      await act(async () => { receiveDelayedCopy() })
      await act(async () => finishHistory(new Response(null, { status: 500 })))
      expect(messageText().includes(previewEdit.body)).toBe(true)
      expect(cache.get(channel, 'root')?.replies.at(-1)?.contentVersion).toBe(previewEdit.contentVersion)
      expect(cache.fresh(channel, 'root')).toBe(false)
      expect(markRead).not.toHaveBeenCalled()
      await act(async () => root.findAllByType('button').find(button => button.children.includes('Try again'))!.props.onClick())
      await act(async () => { receiveDelayedCopy() })
      await act(async () => finishHistory(page([row(2)])))
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      expect(messageText().includes(retryEdit.body)).toBe(true)
      expect(cache.get(channel, 'root')?.replies.at(-1)?.contentVersion).toBe(retryEdit.contentVersion)
      expect(markRead).toHaveBeenCalledTimes(1)
      expect(latestReads).toBe(3)
      expect(olderReads).toBe(2)
      return
    }
    if (outcome === 'workspace-switch') {
      await act(async () => { close(); tree!.update(list(nextWorkspace)) })
      expect(drawn(5)).toBe(false)
      await act(async () => open())
      await act(async () => finishHistory(new Response(null, { status: 403 })))
      expect(drawn(8)).toBe(true)
      expect(drawn(5)).toBe(false)
      expect(markRead).toHaveBeenCalledTimes(1)
      expect(receipts.at(-1)).toEqual({ token: nextWorkspace.sessionToken, thread: otherParent.id })
      return
    }
    if (outcome === 'reopen') {
      await act(async () => close())
      await act(async () => open())
      expect(drawn(5)).toBe(false)
      await act(async () => finishHistory(new Response(null, { status: 403 })))
      expect(threadBox()).toBeUndefined()
      expect(markRead).not.toHaveBeenCalled()
      expect(olderReads).toBe(1)
      expect(latestReads).toBe(2)
      return
    }
    if (outcome === 'resync' || outcome === 'resync denied') {
      await act(async () => { window.dispatchEvent(new Event('honmaru:resync')); await vi.advanceTimersByTimeAsync(300) })
      expect(drawn(5)).toBe(false)
      expect(latestReads).toBe(2)
      expect(olderReads).toBe(1)
    }
    if (outcome === 'live-delete') {
      await act(async () => {
        window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: { ...row(5), deleted: true } }))
        window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: row(6) }))
      })
      expect(drawn(5)).toBe(false)
      expect(drawn(6)).toBe(true)
    }
    if (outcome === 'clear') cache.clear()
    await act(async () => finishHistory(outcome === 'denied' || outcome === 'resync denied' ? new Response(null, { status: 403 }) : outcome === 'retry' || outcome === 'resync'
      ? new Response(null, { status: 500 }) : page([row(2, 'Missed edit')])))
    if (outcome === 'denied' || outcome === 'resync denied' || outcome === 'clear') {
      expect(drawn(5)).toBe(false)
      expect(threadBox()).toBeUndefined()
      expect(cache.get(channel, 'root')).toBeUndefined()
      expect(markRead).not.toHaveBeenCalled()
    } else {
      if (outcome === 'retry') {
        expect(drawn(5)).toBe(false)
        expect(cache.fresh(channel, 'root')).toBe(false)
        await act(async () => root.findAllByType('button').find(button => button.children.includes('Try again'))!.props.onClick())
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      expect(drawn(outcome === 'live-delete' ? 6 : 5)).toBe(true)
      if (outcome === 'live-delete') expect(drawn(5)).toBe(false)
      expect(drawn(1)).toBe(false)
      expect(JSON.stringify(tree!.toJSON())).toContain('Missed edit')
      expect(threadBox()?.props.value).toBe('Draft survives reconnect')
      expect(markRead).toHaveBeenCalledTimes(1)
      expect(markRead).toHaveBeenCalledWith(row(outcome === 'live-delete' ? 6 : 5).createdAt)
      expect(latestReads).toBe(outcome === 'retry' || outcome === 'resync' ? 3 : 2)
      expect(olderReads).toBe(1)
      if (outcome === 'complete') {
        await act(async () => root.findByProps({ className: 'slk-thread-link' }).props.onClick())
        expect(markRead).toHaveBeenCalledTimes(1)
        expect(latestReads).toBe(2)
      }
    }
  } finally {
    act(() => tree?.unmount())
    clearMessageCaches()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})
