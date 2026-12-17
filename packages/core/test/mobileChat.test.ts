import { expect, test, vi } from 'vitest'
import { editBody, publicRoom, unchanged, canEdit, draftBox, forward, preview, sendDraft, type ChatMessage } from '../../../apps/mobile/src/lib/chat'

const photo = { id: 'old', name: 'photo.png', type: 'image/png', size: 3, url: '/files/old?secret' }
const message: ChatMessage = {
  id: 'reply', parentId: 'root', body: 'secret', channel: 'dm:a', files: [photo],
  kind: 'message', mine: true, deleted: false, authorName: 'Alex', authorRef: 'a', createdAt: '', replyCount: 0,
}
test('draft scopes separate accounts, channels, thread ids and literal separators', () => {
  expect(new Set([draftBox('a','b','c'), draftBox('b','b','c'), draftBox('a','b#thread:c',null), draftBox('a','b','d')]).size).toBe(4)
})
test('private forwards omit the author, body, files and signed addresses until consent', async () => {
  const send = vi.fn(), copy = vi.fn()
  await forward(message, 'org', 'b:x', 'note', false, copy, send)
  expect(send).toHaveBeenCalledWith('note\nhttps://app.honmaruai.com/#/m/reply/org', [])
  expect(copy).not.toHaveBeenCalled()
  expect(preview(message,'org','',true)).toContain('secret')
})
test('forward copies every file in order and never sends a partial set', async () => {
  const send = vi.fn(), copy = vi.fn().mockResolvedValueOnce('new').mockRejectedValueOnce(Error('gone'))
  await expect(forward({...message,files:[photo,photo]}, 'org','b:x','',true,copy,send)).rejects.toThrow('gone')
  expect(send).not.toHaveBeenCalled()
  await forward(message,'org','b:x','',true,async () => 'new',send)
  expect(send).toHaveBeenCalledWith(expect.not.stringContaining('?secret'), ['new'])
})
test('attachment-only reply keeps thread and retry id, edit payload excludes pending files', () => {
  expect(sendDraft('','root',true,['new'],'tmp-x')).toEqual({ body:'', parentId:'root', alsoChannel:true, files:['new'],clientId:'tmp-x' })
  expect(canEdit({...message,mine:false})).toBe(false)
  expect(canEdit({...message,deleted:true})).toBe(false)
  expect(canEdit(message)).toBe(true)
  expect(editBody(message, " revised ")).toEqual({messageId:"reply",body:"revised"})
  expect(() => editBody({...message,mine:false}, "hello")).toThrow()
})

test('public rooms omit private in /businesses, missing rooms and DMs stay private', () => {
  expect(publicRoom('b:public', [{slug:'public'}])).toBe(true)
  expect(publicRoom('b:private', [{slug:'private', private:true}])).toBe(false)
  expect(publicRoom('b:unknown', [])).toBe(false)
  expect(publicRoom('dm:a', [{slug:'a'}])).toBe(false)
})
test('reject a changed source before sending a forwarded copy', () => {
  expect(unchanged(message, {...message,files:[{...photo,url:'new signature'}]})).toBe(true)
  expect(unchanged(message, {...message,deleted:true})).toBe(false)
  expect(unchanged(message, {...message,files:[]})).toBe(false)
  expect(unchanged(message, {...message,body:'changed'})).toBe(false)
  expect(unchanged(message, undefined)).toBe(false)
})

test('shared pages use the scoped Worker cursor, including an empty intermediate page', async () => {
  const { getSharedPage } = await import('../../../apps/mobile/src/lib/chat')
  const request = vi.fn().mockResolvedValueOnce({ items: [], nextCursor: 'more' })
    .mockResolvedValueOnce({ items: [{ id: 'r', parentId: 'root', files: [photo], links: ['https://example.org'] }], nextCursor: null })
  const first = await getSharedPage({ request }, 'org', 'dm:person')
  const second = await getSharedPage({ request }, 'org', 'dm:person', first.nextCursor)
  expect(request).toHaveBeenLastCalledWith('/channels/details', { query: { orgId: 'org', channel: 'dm:person', shared: 1, limit: 24, before: 'more' } })
  expect(second.items[0].files).toEqual([photo])
  expect(second.items[0].links).toEqual(['https://example.org'])
  request.mockResolvedValueOnce({ links: [] })
  await expect(getSharedPage({ request }, 'org', 'dm:person')).rejects.toThrow()
})

test('the gallery opens web links only, without credentials or signed media URLs', async () => {
  const { sharedLink } = await import('../../../apps/mobile/src/lib/chat')
  expect(sharedLink('https://example.com/hello')).toBe('https://example.com/hello')
  for (const url of ['file:///local', 'invalid', 'honmaru://join', 'https://name:pass@test.com/', 'https://files.test/a?s=token&e=3']) expect(sharedLink(url)).toBeNull()
})
