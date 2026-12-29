import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import { ClassicList } from './ClassicList'
import { clearMessageCaches } from '../utils/channelMessageCache'

const api = { httpBase: 'https://example.test', orgId: 'org', sessionToken: 'session' }
const channel = 'b:general'
const row = (n: number, body = `Reply ${n}`) => ({ id: `r${n}`, parentId: 'root', body, channel, kind: 'message', createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, n)).toISOString() })
const parent = { ...row(0, 'Starter'), id: 'root', parentId: null, replyCount: 4 }

it('keeps one thread composer and a live mention overlay when Activity changes width', async () => {
  const media = Object.assign(new EventTarget(), { matches: true })
  const location = { hash: '' }
  const window = Object.assign(new EventTarget(), {
    location, history: { state: null, pushState() {}, go() {} },
    matchMedia: (query: string) => query === '(min-width: 720px)' ? media : Object.assign(new EventTarget(), { matches: false }),
  })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', Object.assign(new EventTarget(), { querySelector: () => null, visibilityState: 'visible', hasFocus: () => true }))
  vi.stubGlobal('location', location)
  vi.stubGlobal('requestAnimationFrame', vi.fn())


  vi.stubGlobal('getComputedStyle', () => ({}))
  vi.stubGlobal('fetch', async (url: string) => {
    switch (new URL(url).pathname) {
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
        selectionStart: 9, style: {}, className: 'slk-input', offsetWidth: media.matches ? 480 : 300, scrollHeight: 60,
      }) : null })
    })
    const root = tree!.root
    await act(async () => root.findByProps({ 'data-activity': '1' }).props.onClick())
    await act(async () => root.findByProps({ 'data-kind': 'mention' }).props.onClick())
    const boxes = () => root.findAllByType('textarea').filter(el => el.props['aria-label'] === 'Reply in thread')
    await act(async () => boxes()[0].props.onChange({ nativeEvent: {}, target: { value: '@everyone' }, currentTarget: { value: '@everyone' } }))
    for (const matches of [true, false, true]) {
      await act(async () => {
        media.matches = matches
        media.dispatchEvent(new Event('change'))
      })
      expect(boxes().length).toBe(1)
      expect(boxes()[0].props.value).toBe('@everyone')
      expect(root.findByType('mark').parent?.props.style.width).toBe(matches ? 480 : 300)
    }
  } finally {
    act(() => tree?.unmount())
    clearMessageCaches()
    vi.unstubAllGlobals()
  }
})
