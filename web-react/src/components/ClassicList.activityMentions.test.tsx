import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import { ClassicList } from './ClassicList'
import { clearMessageCaches } from '../utils/channelMessageCache'

const api = { httpBase: 'https://example.test', orgId: 'org', sessionToken: 'session' }
const channel = 'b:general'
const row = (n: number, body = `Reply ${n}`) => ({ id: `r${n}`, parentId: 'root', body, channel, kind: 'message', createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, n)).toISOString() })
const parent = { ...row(0, 'Starter'), id: 'root', parentId: null, replyCount: 4 }

it.each([800, 1000])('clears previous threads on Activity entry and keeps selected replies across resize from %ipx', async width => {
  const media = Object.assign(new EventTarget(), { matches: true })
  const split = Object.assign(new EventTarget(), { matches: width >= 900 })
  const location = { hash: '' }
  const window = Object.assign(new EventTarget(), {
    location, history: { state: null, pushState() {}, go() {} },
    matchMedia: (query: string) => query === '(min-width: 720px)' ? media : query === '(min-width: 900px)' ? split : Object.assign(new EventTarget(), { matches: false }),
  })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', Object.assign(new EventTarget(), { querySelector: () => null, visibilityState: 'visible', hasFocus: () => true }))
  vi.stubGlobal('location', location)
  vi.stubGlobal('requestAnimationFrame', vi.fn())

  vi.stubGlobal('getComputedStyle', () => ({}))
  vi.stubGlobal('fetch', async (url: string) => {
    switch (new URL(url).pathname) {
      case '/channels': return Response.json({ agents: [
        { id: 'a', name: 'Painter', handle: 'painter', placed: true, channels: [channel] },
        { id: 'b', name: 'Other', handle: 'other', placed: true, channels: ['b:other'] },
      ] })
      case '/channels/messages': return Response.json({ messages: [parent], more: false })
      case '/channels/activity': return Response.json({ items: [{ type: 'mention', message: row(1) }] })
      case '/channels/thread': return Response.json({ parent, replies: [row(1)] })
      default: return new Response(null, { status: 404 })
    }
  })
  let tree: ReactTestRenderer | undefined
  try {
    const noOp = () => {}
    const changeChannel = async () => null
    const list = <ClassicList
        jamStates={{}} userId="reader" orgName="Test" pending={[]} sent={[]} decided={[]}
        businesses={[{ slug: 'general', name: 'General' }]} presence={{}} api={api}
        onOpen={noOp} onNudge={noOp} onDecide={noOp} onSearch={noOp} onCompose={noOp}
        onTellAI={noOp} onImmersive={noOp} renderCard={() => null} onWorkspace={noOp}
        onCreateChannel={changeChannel} onRenameChannel={changeChannel} onDeleteChannel={changeChannel}
      />

    await act(async () => {
      tree = create(list, { createNodeMock: el => el.type === 'textarea' ? Object.assign(new EventTarget(), {
        selectionStart: 9, style: {}, className: 'slk-input', offsetWidth: split.matches ? 480 : 300, scrollHeight: 60,
      }) : null })
    })
    const root = tree!.root
    const boxes = () => root.findAllByType('textarea').filter(el => el.props['aria-label'] === 'Reply in thread')
    const activity = () => act(async () => root.findByProps({ 'data-activity': '1' }).props.onClick())
    await act(async () => root.findByProps({ className: 'slk-thread-link' }).props.onClick())
    expect(boxes()).toHaveLength(1)
    await activity()
    expect(boxes()).toHaveLength(0)
    const notification = root.findByProps({ 'data-kind': 'mention' })
    if (!split.matches) return
    await act(async () => notification.props.onClick())
    const value = '@everyone @painter @other'
    await act(async () => boxes()[0].props.onChange({ nativeEvent: {}, target: { value }, currentTarget: { value } }))
    for (const width of [900, 899, 720, 719, 800, 900]) {
      await act(async () => {
        media.matches = width >= 720
        split.matches = width >= 900
        split.dispatchEvent(new Event('change'))
        media.dispatchEvent(new Event('change'))
      })
      expect(boxes().length).toBe(1)
      expect(boxes()[0].props.value).toBe(value)
      const marks = root.findAllByType('mark')
      expect(marks.map(mark => mark.children.join(''))).toEqual(['@everyone', '@painter'])
      expect(marks[0].parent?.props.style.width).toBe(split.matches ? 480 : 300)
      expect(root.findAllByProps({ className: 'slk-inbox-view' })).toHaveLength(split.matches ? 1 : 0)
    }
    await activity()
    await act(async () => {
      split.matches = false
      split.dispatchEvent(new Event('change'))
    })
    expect(boxes()).toHaveLength(0)
  } finally {
    act(() => tree?.unmount())
    clearMessageCaches()
    vi.unstubAllGlobals()
  }
})
