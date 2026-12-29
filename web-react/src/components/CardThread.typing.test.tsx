import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, test, vi } from 'vitest'
import { getLocale } from '../utils/locale'
import { CardThread } from './CardThread'

let thread: ReactTestRenderer | undefined

afterEach(() => {
  act(() => thread?.unmount())
  thread = undefined
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('draft keystrokes skip timeline formatting, while new comments and a new day still update it', async () => {
  const today = new Date(2026, 11, 26, 23, 59)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(today)
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', new EventTarget())
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() })

  const comment = {
    id: 'one',
    author: 'p1',
    authorName: 'Reader',
    body: 'Hi @teammate',
    mentions: ['p0'],
    createdAt: today.toISOString(),
  }

  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('/comments?')) return Response.json({ comments: [comment] })
    if (url.includes('/members?')) {
      return Response.json({ members: [{ ref: 'p0', name: 'Teammate', handle: 'teammate' }] })
    }
    return Response.json({ events: [] })
  })

  const formatTime = vi.spyOn(Date.prototype, 'toLocaleTimeString')
  await act(async () => {
    thread = create(
      <CardThread httpBase="https://example.test" orgId="org" sessionToken="session"
        cardId="card" userId="p0" version="1" alwaysOpen />,
    )
  })

  const root = thread!.root
  const box = root.findByType('textarea')
  const firstTime = () => root.findAllByProps({ className: 'thread-when' })[0].children[0]
  const sameDayTime = firstTime()
  expect(root.findByProps({ className: 'mention m-person' }).children).toEqual(['@teammate'])
  expect(root.findByProps({ className: 'thread-row t-comment mentions-you' })).toBeDefined()

  formatTime.mockClear()
  act(() => box.props.onChange({ target: { value: 'draft' } }))
  expect(box.props.value).toBe('draft')
  expect(formatTime).not.toHaveBeenCalled()

  act(() => {
    window.dispatchEvent(new CustomEvent('honmaru:comment', {
      detail: { cardId: 'card', comment: { ...comment, id: 'two', body: 'Live reply' } },
    }))
  })
  expect(root.findAllByProps({ className: 'thread-comment' })).toHaveLength(2)
  expect(JSON.stringify(thread!.toJSON())).toContain('Live reply')
  expect(box.props.value).toBe('draft')

  vi.setSystemTime(new Date(2026, 11, 27, 0, 1))
  act(() => box.props.onChange({ target: { value: 'draft after midnight' } }))
  const date = today.toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' })
  expect(firstTime()).toBe(date + ' ' + sameDayTime)
})
