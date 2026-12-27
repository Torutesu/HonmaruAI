import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, test, vi } from 'vitest'
import type { ChannelMessage } from '../types/card'
import { forwardMessage } from '../utils/forward'
import { ForwardSheet } from './Sheet'

vi.mock('react-dom', async (original) => ({
  ...await original<typeof import('react-dom')>(),
  createPortal: (node: React.ReactNode) => node,
}))
vi.mock('./Attachments', () => ({ MessageFiles: () => null }))

test('forward retries after an attachment policy outage without duplicating a send whose reply was lost', async () => {
  vi.stubGlobal('document', Object.assign(new EventTarget(), { body: {} }))
  vi.stubGlobal('location', { origin: 'https://chat.test', pathname: '/' })
  vi.stubGlobal('requestAnimationFrame', vi.fn())
  vi.stubGlobal('cancelAnimationFrame', vi.fn())

  const api = { httpBase: 'https://api.test', orgId: 'org', sessionToken: 'test' }
  const message: ChannelMessage = {
    id: 'original', channel: 'b:source', kind: 'message', body: 'A note', authorName: 'Author',
    authorRef: 'author', mine: false, cardId: null, createdAt: '2026-12-27T00:00:00Z',
    files: [{ id: 'source', name: 'note.txt', type: 'text/plain', size: 1, url: '/files/source' }],
  }
  const posts: Array<{ clientId?: string; body: string; files: string[] }> = []
  const delivered = new Set<string>()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/media/urls')) return Response.json({ files: { source: { url: '/files/source?s=test' } } })
    if (url.includes('/files/source?')) return new Response('x')
    if (url.includes('/channels/files?')) return Response.json({ file: { id: 'copy-' + posts.length } })
    expect(url).toBe('https://api.test/channels/messages')
    const body = JSON.parse(String(init?.body))
    posts.push(body)
    if (posts.length === 1) return Response.json({ code: 'dlp-unavailable' }, { status: 503 })
    delivered.add(body.clientId ?? 'unkeyed-' + posts.length)
    if (posts.length === 2) throw Error('Response lost')
    return Response.json({})
  }))

  const close = vi.fn()
  let tree: ReactTestRenderer | undefined
  try {
    act(() => {
      tree = create(<ForwardSheet base={api.httpBase} message={message} closed={false}
        places={[{ view: 'b:target', name: 'Target', kind: 'channel' }]} onClose={close}
        onSend={async (to, comment, show, clientId) => {
          try {
            await forwardMessage(api, message, to, comment, 'Author', show, clientId)
            return true
          } catch { return false }
        }} />)
    })
    const root = tree!.root
    act(() => root.findByProps({ 'data-forward-to': 'b:target' }).props.onClick())
    const note = root.findByProps({ 'aria-label': 'Add a message (optional)' })
    act(() => note.props.onChange({ target: { value: 'Please review' } }))
    const send = () => act(async () => root.findByProps({ 'data-forward-send': '1' }).props.onClick())

    await send()
    expect(delivered.size).toBe(0)
    expect(root.findByProps({ role: 'alert' }).children).toContain('That did not send. Try again.')
    expect(note.props.value).toBe('Please review')
    expect(close).not.toHaveBeenCalled()

    await send()
    expect(delivered.size).toBe(1)
    expect(close).not.toHaveBeenCalled()

    await send()
    expect(delivered.size).toBe(1)
    expect(close).toHaveBeenCalledOnce()
    expect(posts.map((p) => p.files)).toEqual([['copy-0'], ['copy-1'], ['copy-2']])
    expect(posts[0].clientId).toMatch(/^tmp-/)
    expect(posts.every((post) => post.clientId === posts[0].clientId && post.body === posts[0].body)).toBe(true)
  } finally {
    act(() => tree?.unmount())
    vi.unstubAllGlobals()
  }
})
