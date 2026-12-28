import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { parseRoute } from './route'
import { copyImage, createForwardSender } from './forward'
beforeEach(() => { vi.stubGlobal('location', { origin:'https://chat.test', pathname:'/' }) })
const api = { httpBase:'https://api.test', sessionToken:'user', orgId:'org:a' }
const file = { id:'old', name:'p.png', type:'image/png', size:1, url:'/files/old?s=secret' }
const message = { id:'msg', body:'caption', files:[file] }
afterEach(() => { vi.unstubAllGlobals() })
it('shares only a scoped link and note without reading private files by default', async () => {
  const request = vi.fn().mockResolvedValue(Response.json({}))
  vi.stubGlobal('fetch', request)
  await createForwardSender(api)(message, 'target', 'note', 'Alice')
  expect(request).toHaveBeenCalledTimes(1)
  const link = JSON.parse(request.mock.calls[0][1].body).body.split('\n')[1]
  expect(parseRoute(new URL(link).hash)).toMatchObject({messageId:'msg', messageOrg:'org:a'})
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({orgId:'org:a',channel:'target',body:'note\nhttps://chat.test/#/m/msg/org%3Aa',clientId:expect.stringMatching(/^tmp-/)})
})
it('copies bytes under a fresh id and never sends signed URLs', async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({files:{old:{url:'/files/old?s=fresh'}}}))
    .mockResolvedValueOnce(new Response('x')).mockResolvedValueOnce(Response.json({file:{id:'new'}})).mockResolvedValueOnce(Response.json({}))
  vi.stubGlobal('fetch', request)
  await createForwardSender(api)(message, 'target', 'note', 'Alice', true)
  expect(request.mock.calls[1][0]).toBe('https://api.test/files/old?s=fresh')
  expect(request.mock.calls[2][0]).toContain('channel=target')
  expect(await request.mock.calls[2][1].body.text()).toBe('x')
  const sent = JSON.parse(request.mock.calls[3][1].body)
  expect(sent.files).toEqual(['new'])
  expect(sent.body).toContain('caption')
  expect(sent.body).not.toContain('?s=')
})
it('aborts instead of forwarding a partial message when a file is unavailable', async () => {
  const request = vi.fn().mockResolvedValue(Response.json({files:{}}))
  vi.stubGlobal('fetch', request)
  await expect(createForwardSender(api)(message, 'target', '', 'Alice', true)).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(1)
})

it('rejects signed links in the source text or note before uploading', async () => {
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  await expect(createForwardSender(api)({ ...message, body:'https://cdn.test/f/key/org/file?t=image&s=secret' }, 'target', '', 'Alice', true)).rejects.toThrow()
  await expect(createForwardSender(api)(message, 'target', '/files/p?e=1&s=secret', 'Alice')).rejects.toThrow()
  expect(request).not.toHaveBeenCalled()
})

it('bounds uncertain forwards without forgetting an earlier send ID', async () => {
  const request = vi.fn(async (_url: string, _init?: RequestInit): Promise<Response> => { throw new Error('Response lost') })
  vi.stubGlobal('fetch', request)
  const forward = createForwardSender(api)
  for (let i = 0; i < 32; i++) {
    await expect(forward(message, 'target', `Note ${i}`, 'Alice')).rejects.toThrow('Response lost')
  }
  const first = JSON.parse(String(request.mock.calls[0][1]?.body))

  await expect(forward(message, 'target', 'New note', 'Alice', true)).rejects.toThrow('Too many unconfirmed forwards')
  expect(request).toHaveBeenCalledTimes(32)

  request.mockImplementation(async () => Response.json({}))
  await forward(message, 'target', 'Note 0', 'Alice')
  expect(JSON.parse(String(request.mock.calls[32][1]?.body)).clientId).toBe(first.clientId)
  await forward(message, 'target', 'New note', 'Alice')
  expect(request).toHaveBeenCalledTimes(34)
})

it('rejects signed links before hashing, and frees capacity after failed copies and policy refusals', async () => {
  const digest = vi.spyOn(crypto.subtle, 'digest')
  const request = vi.fn(async (url: string) => url.endsWith('/media/urls')
    ? Response.json({ files: {} })
    : Response.json({ code: 'dlp-unavailable' }, { status: 503 }))
  vi.stubGlobal('fetch', request)
  const forward = createForwardSender(api)
  try {
    await expect(forward(message, 'target', '/files/p?s=test', 'Alice')).rejects.toThrow('Signed media link')
    expect(digest).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
    for (let i = 0; i < 33; i++) {
      await expect(forward(message, 'target', `Copy ${i}`, 'Alice', true)).rejects.toThrow('File unavailable')
      await expect(forward(message, 'target', `Refusal ${i}`, 'Alice')).rejects.toThrow('Forward failed')
    }
    expect(digest).toHaveBeenCalledTimes(66)
    expect(request).toHaveBeenCalledTimes(66)
    request.mockImplementation(async () => Response.json({}))
    await forward(message, 'target', 'A fresh forward', 'Alice')
  } finally {
    digest.mockRestore()
  }
})

it('writes image bytes rather than the signed address during the click', async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({files:{old:{url:'/files/old?s=fresh'}}}))
    .mockResolvedValueOnce(new Response('x', {headers:{'content-type':'image/png'}}))
  vi.stubGlobal('fetch', request)
  const write = vi.fn()
  vi.stubGlobal('navigator', { clipboard: { write } })
  vi.stubGlobal('ClipboardItem', class { constructor(readonly data: Record<string,Promise<Blob>>) {} })
  const copying = copyImage(api, file)
  expect(write).toHaveBeenCalledOnce()
  await copying
  const blob = await write.mock.calls[0][0][0].data['image/png']
  expect(await blob.text()).toBe('x')
})
