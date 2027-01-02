import assert from 'node:assert/strict'
import test from 'node:test'
import { coversOldest, threadCursor, threadRows } from '../src/lib/threadHistory.ts'

const row = id => ({ id, createdAt: '2026-12-27T00:00:00.000Z' })
const parent = row('parent')
const oldest = row('oldest')
const middle = row('middle')
const newest = row('newest')

test('older pages preserve server order across timestamp ties and update the parent', () => {
  const deletedParent = { ...parent, deleted: true }
  const page = { parent: deletedParent, replies: [oldest, middle], more: false, nextCursor: null }
  assert.deepEqual(threadRows(page, [parent, middle, newest], 'cursor'), [deletedParent, oldest, middle, newest])
  assert.equal(threadCursor(page, 'cursor'), null)
})

test('a refresh uses a complete snapshot when the oldest displayed reply falls outside its page', () => {
  assert.equal(coversOldest({ parent, replies: [middle, newest], more: true }, oldest), false)
  assert.equal(coversOldest({ parent, replies: [oldest, middle, newest], more: true }, oldest), true)
  assert.equal(coversOldest({ parent, replies: [newest], more: false }, oldest), true)
})

test('a legacy response replaces the current window and closes paging', () => {
  const page = { parent, replies: [oldest, newest] }
  assert.deepEqual(threadRows(page, [parent, middle, newest], 'cursor'), [parent, oldest, newest])
  assert.equal(threadCursor(page, 'cursor'), null)
})

test('non-progressing cursors fail so the caller can keep the old cursor and retry', () => {
  assert.equal(threadCursor({ parent, replies: [middle], more: true, nextCursor: 'new' }, 'old'), 'new')
  for (const page of [
    { parent, replies: [], more: true, nextCursor: 'new' },
    { parent, replies: [middle], more: true, nextCursor: 'old' },
    { parent, replies: [middle], more: true, nextCursor: null },
  ]) assert.throws(() => threadCursor(page, 'old'))
})
