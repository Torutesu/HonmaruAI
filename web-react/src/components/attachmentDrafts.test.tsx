import React from 'react'
import { act, create } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import { clipboardFiles, useUploads } from './Attachments'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
it('accepts clipboard image items when the file list is empty, without duplicates', () => {
  const photo = new File(['x'], 'photo.png', { type: 'image/png' })
  const items = [{ kind: 'file', getAsFile: () => photo }]
  for (const files of [[], [photo]]) expect(clipboardFiles({ files, items } as unknown as DataTransfer)).toEqual([photo])
})
it('routes late uploads back to their draft and blocks expired attachments', async () => {
  vi.useFakeTimers()
  let finish!: (r: Response) => void
  vi.stubGlobal('fetch', () => new Promise<Response>(resolve => { finish = resolve }))
  let up!: ReturnType<typeof useUploads>
  function Box({ id }: { id: string }) {
    up = useUploads({ httpBase: '', orgId: 'org', sessionToken: 'token' }, vi.fn(), id)
    return null
  }
  let ui!: ReturnType<typeof create>
  act(() => { ui = create(<Box id="alice:a"/>) })
  await act(async () => up.add([new File(['x'], 'a.txt')], 'a'))
  act(() => ui.update(<Box id="alice:thread"/>))
  await act(async () => finish(Response.json({ file: { id: 'f' } })))
  expect(up.items).toHaveLength(0)
  act(() => ui.update(<Box id="bob:a"/>))
  expect(up.ids).toEqual([])
  act(() => ui.update(<Box id="alice:a"/>))
  expect(up.ids).toEqual(['f'])
  act(() => { vi.advanceTimersByTime(86400000) })
  expect(up.ids).toEqual([])
  expect(up.items[0].state).toBe('failed')
  act(() => ui.unmount())
})

it('restores uploaded files across reloads without retaining URLs or credentials', () => {
  const kept = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => k === 'sessionToken' ? 'session-secret' : kept.get(k) || null,
    setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) })
  let up!: ReturnType<typeof useUploads>
  function Box({ id }: { id: string }) {
    up = useUploads({ httpBase: 'https://api.test', orgId: 'org', sessionToken: 'session-secret' }, vi.fn(), id)
    return null
  }
  let ui!: ReturnType<typeof create>
  const open = (id: string) => act(() => { ui = create(<Box id={id}/>) })
  open('alice:thread')
  const id = 'f_' + '1'.repeat(24)
  act(() => up.restore([{ id, name: 'photo.png', type: 'image/png', size: 3, url: '/files/photo?s=secret' }]))
  act(() => ui.unmount())
  expect(JSON.stringify([...kept])).not.toContain('secret')
  open('bob:thread')
  expect(up.ids).toEqual([])
  act(() => ui.update(<Box id="alice:thread"/>))
  expect(up.ids).toEqual([id])
  expect(up.items[0].name).toBe('photo.png')
  act(() => up.clear())
  act(() => ui.unmount())
  open('alice:thread')
  expect(up.ids).toEqual([])
  act(() => ui.unmount())
})
