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

function uploadBox(scope = 'room') {
  const problem = vi.fn()
  let uploads!: ReturnType<typeof useUploads>
  function Box({ id }: { id: string }) {
    uploads = useUploads({ httpBase: '', orgId: 'org', sessionToken: 'token' }, problem, id)
    return null
  }
  const ui = create(<Box id={scope}/>)
  return {
    get uploads() { return uploads },
    problem,
    switchTo: (id: string) => act(() => ui.update(<Box id={id}/>)),
    close: () => act(() => ui.unmount()),
  }
}

function pendingRequests() {
  const requests: {
    signal: AbortSignal | null | undefined
    resolve: (response: Response) => void
    reject: (error: Error) => void
  }[] = []
  const fetch = vi.fn((_url: string, init: RequestInit) =>
    new Promise<Response>((resolve, reject) => requests.push({ signal: init.signal, resolve, reject })))
  vi.stubGlobal('fetch', fetch)
  return { fetch, requests }
}

it('cancels just the removed transfer and ignores its late response body', async () => {
  const { requests } = pendingRequests()
  const box = uploadBox()
  try {
    const removed = new File(['photo'], 'remove.png', { type: 'image/png' })
    await act(async () => box.uploads.add([removed, new File(['keep'], 'keep.txt')], 'room'))
    let body!: (data: unknown) => void
    const json = vi.fn(() => new Promise(resolve => { body = resolve }))
    await act(async () => requests[0].resolve({ ok: true, json } as unknown as Response))
    expect(json).toHaveBeenCalledOnce()

    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    const { key, preview } = box.uploads.items[0]
    try {
      act(() => box.uploads.remove(key))
      expect(revoke).toHaveBeenCalledWith(preview)
      await act(async () => {
        body({ file: { id: 'removed' } })
        requests[1].resolve(Response.json({ file: { id: 'kept' } }))
      })
      expect(box.uploads.ids).toEqual(['kept'])
      expect(box.uploads.items.map(item => item.name)).toEqual(['keep.txt'])
      expect(box.problem).not.toHaveBeenCalled()
      expect(requests[0].signal?.aborted).toBe(true)
      expect(requests[1].signal?.aborted).toBe(false)
    } finally {
      revoke.mockRestore()
    }
  } finally {
    box.close()
  }
})

it('skips the request when an attachment is removed during preparation', async () => {
  const { fetch } = pendingRequests()
  let finish!: (bitmap: unknown) => void
  const close = vi.fn()
  vi.stubGlobal('createImageBitmap', () => new Promise(resolve => { finish = resolve }))
  const box = uploadBox()
  try {
    act(() => box.uploads.add([new File(['photo'], 'photo.png', { type: 'image/png' })], 'room'))
    act(() => box.uploads.remove(box.uploads.items[0].key))
    await act(async () => finish({ width: 32, height: 32, close }))
    expect(close).toHaveBeenCalledOnce()
    expect(fetch).not.toHaveBeenCalled()
    expect(box.problem).not.toHaveBeenCalled()
  } finally {
    box.close()
  }
})

it('releases the video metadata reader when its draft is cleared', async () => {
  const { fetch } = pendingRequests()
  const box = uploadBox()
  const video = { src: '', onloadedmetadata: null, onerror: null, removeAttribute: vi.fn(), load: vi.fn() }
  vi.stubGlobal('document', { createElement: () => video })
  const revoke = vi.spyOn(URL, 'revokeObjectURL')
  try {
    act(() => box.uploads.add([new File(['video'], 'clip.mp4', { type: 'video/mp4' })], 'room'))
    const src = video.src
    expect(src).toMatch(/^blob:/)
    await act(async () => box.uploads.clear())
    expect(video.load).toHaveBeenCalledOnce()
    expect(video.onloadedmetadata).toBeNull()
    expect(revoke).toHaveBeenCalledWith(src)
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    box.close()
    revoke.mockRestore()
  }
})

it('clears a background draft without cancelling transfers in the current room', async () => {
  const { requests } = pendingRequests()
  const box = uploadBox()
  try {
    await act(async () => box.uploads.add([new File(['old'], 'old.txt')], 'room'))
    box.switchTo('other')
    expect(requests[0].signal?.aborted).toBe(false)
    await act(async () => box.uploads.add([new File(['new'], 'new.txt')], 'other'))
    act(() => box.uploads.clear('room'))
    await act(async () => {
      requests[0].reject(new DOMException('Aborted', 'AbortError'))
      requests[1].resolve(Response.json({ file: { id: 'new' } }))
    })
    expect(box.uploads.ids).toEqual(['new'])
    box.switchTo('room')
    expect(box.uploads.items).toEqual([])
    expect(box.problem).not.toHaveBeenCalled()
    expect(requests[0].signal?.aborted).toBe(true)
    expect(requests[1].signal?.aborted).toBe(false)
  } finally {
    box.close()
  }
})

it('stops active transfers on unmount and ignores late failures', async () => {
  const { requests } = pendingRequests()
  const box = uploadBox()
  await act(async () => box.uploads.add([new File(['x'], 'pending.txt')], 'room'))
  box.close()
  await act(async () => requests[0].reject(new TypeError('Connection closed')))
  expect(box.problem).not.toHaveBeenCalled()
  expect(requests[0].signal?.aborted).toBe(true)
})

it('reports a dropped response and lets the user remove and re-add the file', async () => {
  const { requests } = pendingRequests()
  const box = uploadBox()
  const file = new File(['x'], 'retry.txt')
  try {
    await act(async () => box.uploads.add([file], 'room'))
    await act(async () => requests[0].reject(new TypeError('Response lost')))
    expect(box.problem).toHaveBeenCalledExactlyOnceWith('Response lost')
    expect(box.uploads.invalid()).toBe(true)
    expect(box.uploads.busy).toBe(false)

    act(() => box.uploads.remove(box.uploads.items[0].key))
    await act(async () => box.uploads.add([file], 'room'))
    await act(async () => requests[1].resolve(Response.json({ file: { id: 'retry' } })))
    expect(box.uploads.ids).toEqual(['retry'])
    expect(box.uploads.invalid()).toBe(false)
    expect(requests[0].signal?.aborted).toBe(false)
  } finally {
    box.close()
  }
})
