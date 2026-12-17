import React from 'react'
import { act, create } from 'react-test-renderer'
import { expect, test, vi } from 'vitest'
import { SharedItems } from './SharedItems'

vi.mock('../utils/i18n', () => ({ useT: () => (text: string) => text }))
vi.mock('./Attachments', () => ({ MessageFiles: ({ files }: { files: { name: string }[] }) => <div>{files.map(f => f.name)}</div> }))

test('pages through files and reply links, dropping results after losing access', async () => {
  const reply = { id: 'reply', parentId: 'root', at: '2026-09-01', links: ['https://docs.test', 'javascript:alert(1)'], files: [{ name: 'plan.pdf' }] }
  const fetcher = vi.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ items: [reply], nextCursor: 'older' }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ items: [{ ...reply, id: 'root', parentId: null, links: [], files: [{ name: 'photo.png' }] }], nextCursor: 'last' }) })
    .mockResolvedValueOnce({ ok: false, status: 403 })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ items: [], nextCursor: null }) })
  vi.stubGlobal('fetch', fetcher)
  vi.stubGlobal('window', new EventTarget())
  const onJump = vi.fn()
  let tree!: ReturnType<typeof create>
  const click = async (text: string) => act(async () => { tree.root.findAllByType('button').find(b => b.children.includes(text))!.props.onClick() })
  try {
    await act(async () => { tree = create(<SharedItems base="https://example.test" orgId="one" view="b:cafe" headers={{ 'x-session-token': 'token' }} locale="en" onJump={onJump} />) })
    expect(tree.root.findAllByType('a').map(a => a.props.href)).toEqual(['https://docs.test/'])
    await click('Go to the message')
    expect(onJump).toHaveBeenCalledWith('reply', 'root')
    await click('Load more')
    expect(fetcher.mock.calls[1][0]).toContain('before=older')
    expect(JSON.stringify(tree.toJSON())).toContain('photo.png')
    expect(JSON.stringify(tree.toJSON())).toContain('plan.pdf')
    await act(async () => { window.dispatchEvent(new CustomEvent('honmaru:channel-message', { detail: { channel: 'b:cafe', id: 'root', deleted: true } })) })
    expect(fetcher.mock.calls[2][0]).not.toContain('before=')
    expect(tree.root.findAllByType('li')).toHaveLength(0)
    await click('Try again')
    expect(fetcher.mock.calls[3][0]).not.toContain('before=')
    expect(JSON.stringify(tree.toJSON())).toContain('Nothing shared yet')
  } finally { act(() => tree?.unmount()); vi.unstubAllGlobals() }
})
