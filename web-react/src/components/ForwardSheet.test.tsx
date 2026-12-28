import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { ChannelMessage } from '../types/card'
import { createForwardSender } from '../utils/forward'
import { ForwardSheet } from './Sheet'

vi.mock('react-dom', async (original) => ({
  ...await original<typeof import('react-dom')>(),
  createPortal: (node: React.ReactNode) => node,
}))
vi.mock('./Attachments', () => ({ MessageFiles: () => null }))

beforeEach(() => {
  vi.stubGlobal('document', Object.assign(new EventTarget(), { body: {} }))
  const location = { origin: 'https://chat.test', pathname: '/', href: 'https://chat.test/', protocol: 'https:' }
  vi.stubGlobal('location', location)
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location }))
  const saved = new Map([['sessionToken', api.sessionToken], ['userId', api.userId], ['orgId', api.orgId], ['host', 'api.test']])
  vi.stubGlobal('localStorage', { getItem: (key: string) => saved.get(key) ?? null })
  vi.stubGlobal('requestAnimationFrame', vi.fn())
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
})
afterEach(() => vi.unstubAllGlobals())

const api = { httpBase: 'https://api.test', orgId: 'org', sessionToken: 'test', userId: 'sender' }
const message: ChannelMessage = {
  id: 'original', channel: 'b:source', kind: 'message', body: 'A note', authorName: 'Author',
  authorRef: 'author', mine: false, cardId: null, createdAt: '2026-12-27T00:00:00Z',
  files: [{ id: 'source', name: 'note.txt', type: 'text/plain', size: 1, url: '/files/source' }],
}

function forwardFixture(reply: (postNumber: number, clientId: string) => Promise<Response> | Response) {
  const forwardMessage = createForwardSender(api)
  const posts: Array<{ clientId: string; body: string; files: string[] }> = []
  let uploads = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/media/urls')) return Response.json({ files: { source: { url: '/files/source?s=test' } } })
    if (url.includes('/files/source?')) return new Response('x')
    if (url.includes('/channels/files?')) return Response.json({ file: { id: 'copy-' + uploads++ } })
    expect(url).toBe('https://api.test/channels/messages')
    const body = JSON.parse(String(init?.body))
    posts.push(body)
    return reply(posts.length, body.clientId)
  }))

  const close = vi.fn()
  let tree: ReactTestRenderer | undefined
  const unmount = () => act(() => tree?.unmount())
  const root = () => tree!.root
  const note = () => root().findByProps({ 'aria-label': 'Add a message (optional)' })
  const open = () => {
    unmount()
    act(() => {
      tree = create(<ForwardSheet base={api.httpBase} message={message} closed={false}
        places={[{ view: 'b:target', name: 'Target', kind: 'channel' }]} onClose={close}
        onSend={async (to, comment, show) => {
          try {
            await forwardMessage(message, to, comment, 'Author', show)
            return null
          } catch { return 'That did not send. Try again.' }
        }} />)
    })
    act(() => root().findByProps({ 'data-forward-to': 'b:target' }).props.onClick())
    act(() => note().props.onChange({ target: { value: 'Please review' } }))
  }
  const click = () => root().findByProps({ 'data-forward-send': '1' }).props.onClick()
  const send = () => act(async () => { await click() })
  const start = () => act(async () => { void click() })
  return { open, close, unmount, root, note, posts, send, start, uploads: () => uploads }
}

test('reopened forward retries after a policy outage without duplicating a send whose reply was lost', async () => {
  const delivered = new Set<string>()
  const ui = forwardFixture((postNumber, clientId) => {
    if (postNumber === 1 || postNumber === 3) return Response.json({ code: 'dlp-unavailable' }, { status: 503 })
    delivered.add(clientId)
    if (postNumber === 2) throw Error('Response lost')
    return Response.json({})
  })

  try {
    ui.open()
    await ui.send()
    expect(delivered.size).toBe(0)
    expect(ui.root().findByProps({ role: 'alert' }).children).toContain('That did not send. Try again.')
    expect(ui.note().props.value).toBe('Please review')
    expect(ui.close).not.toHaveBeenCalled()

    await ui.send()
    expect(delivered.size).toBe(1)
    expect(ui.close).not.toHaveBeenCalled()

    ui.open()
    await ui.send()
    expect(delivered.size).toBe(1)
    expect(ui.close).not.toHaveBeenCalled()

    ui.open()
    await ui.send()
    expect(delivered.size).toBe(1)
    expect(ui.close).toHaveBeenCalledOnce()
    expect(ui.posts.map((p) => p.files)).toEqual([['copy-0'], ['copy-1'], ['copy-2'], ['copy-3']])
    expect(ui.posts[0].clientId).not.toBe(ui.posts[1].clientId)
    expect(ui.posts[1].clientId).toMatch(/^tmp-/)
    expect(ui.posts.slice(1).every((post) => post.clientId === ui.posts[1].clientId && post.body === ui.posts[1].body)).toBe(true)

    // Once the send is confirmed, a new forward can intentionally send another copy.
    ui.open()
    await ui.send()
    expect(delivered.size).toBe(2)
  } finally {
    ui.unmount()
  }
})

test('a reopened dialog joins the same forward while the first send is slow', async () => {
  const digest = vi.spyOn(crypto.subtle, 'digest')
  let finish!: (response: Response) => void
  const pending = new Promise<Response>((resolve) => { finish = resolve })
  const ui = forwardFixture(() => pending)
  try {
    ui.open()
    await ui.start()
    await vi.waitFor(() => expect(ui.posts).toHaveLength(1))

    ui.open()
    await ui.start()
    expect(digest).toHaveBeenCalledTimes(2)
    await act(async () => { await digest.mock.results[1].value })
    expect(ui.posts).toHaveLength(1)
    expect(ui.uploads()).toBe(1)
  } finally {
    await act(async () => finish(Response.json({})))
    ui.unmount()
    digest.mockRestore()
  }
})
