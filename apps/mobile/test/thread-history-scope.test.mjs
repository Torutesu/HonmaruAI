import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import * as paging from '../src/lib/threadHistory.ts'

// Run the route's actual loader and commit cleanup without mounting native views.
const source = readFileSync(new URL('../src/app/c/[channel].tsx', import.meta.url), 'utf8')
const start = source.indexOf('  const cancelRead =')
const end = source.indexOf('  const renderMessage', start)
assert.ok(start >= 0 && end > start)
const loaderCode = stripTypeScriptTypes(`
export default function createLoader(bindings) {
  const {
    api, here, channel, thread, threadId, token, isCurrentToken, selected, generation,
    focused, pendingRead, pending, history, setMessages, setMore, setCursor, setError, setLoading,
    setSentPreview, setAction, setThread, setKeepHistoryPosition, ApiError, coversOldest, threadRows, threadCursor,
    firstReplyLimit, olderReplyLimit, useCallback, useLayoutEffect, useFocusEffect
  } = bindings
  ${source.slice(start, end)}
  return load
}
`)
const { default: createLoader } = await import(`data:text/javascript,${encodeURIComponent(loaderCode)}`)

class ApiError extends Error {
  constructor(status) {
    super('Access denied')
    this.status = status
  }
}

const parent = { id: 'parent', createdAt: '2026-12-26T12:00:00.000Z' }
const recent = { id: 'recent', createdAt: '2026-12-26T12:00:02.000Z' }
const older = { id: 'older', createdAt: '2026-12-26T12:00:01.000Z' }
const complete = { parent, replies: [older, recent] }

function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function opened(here = 'workspace-a', replyCount, directory = async () => ({ threads: [{ parent, unread: false }] })) {
  const state = { messages: [parent, recent], cursor: 'older-cursor', error: null, keepHistoryPosition: false }
  const thread = { id: parent.id, fromReply: false, replyCount }
  const requests = []
  let activeToken = 'account-a'
  let dispose
  const load = createLoader({
    ...paging, ApiError, here, channel: 'b:room', thread, threadId: thread.id, token: activeToken,
    api: { request: (path, options) => {
      if (path === '/channels/room-threads') return directory(options)
      const answer = deferred()
      requests.push({ path, options, ...answer })
      return answer.promise
    } },
    isCurrentToken: token => token === activeToken,
    selected: { current: thread }, generation: { current: 0 }, focused: { current: true },
    pendingRead: { current: null }, pending: { current: null }, history: { current: { cursor: state.cursor, expanded: false, oldest: recent } },
    setSentPreview: update => { state.preview = typeof update === 'function' ? update(state.preview) : update },
    setMessages: update => { state.messages = typeof update === 'function' ? update(state.messages) : update },
    setCursor: value => { state.cursor = value },
    setError: value => { state.error = value },
    setKeepHistoryPosition: value => { state.keepHistoryPosition = value },
    setLoading: () => {}, setAction: () => {}, setMore: () => {}, setThread: () => {},
    useCallback: callback => callback,
    useLayoutEffect: setup => { dispose = setup() },
    useFocusEffect: () => {},
  })
  return { load, state, requests, dispose, replaceToken: token => { activeToken = token } }
}

test('a denied refresh clears the thread even if an authorized older response arrives later', async () => {
  const view = opened()
  const paging = view.load({ before: view.state.cursor })
  const refresh = view.load()
  view.requests[1].reject(new ApiError(403))
  await refresh
  view.requests[0].resolve({ parent, replies: [older], more: false })
  await paging
  assert.deepEqual(view.state.messages, [])
  assert.equal(view.state.cursor, null)
  assert.equal(view.state.error.message, 'Access denied')
  assert.equal(view.requests.length, 2)
})

test('a changed credential blocks both a pending result and callbacks from the old render', async () => {
  const view = opened()
  const pending = view.load({ before: view.state.cursor })
  view.replaceToken('account-b')
  await view.load()
  view.requests[0].resolve({ parent, replies: [older], more: false })
  await pending
  assert.deepEqual(view.state.messages, [parent, recent])
  assert.equal(view.state.cursor, 'older-cursor')
  assert.equal(view.requests.length, 1)
})

test('a stale refresh cannot fetch a full snapshot with the replacement credential', async () => {
  const view = opened()
  const refresh = view.load()
  view.replaceToken('account-b')
  view.requests[0].resolve({ parent, replies: [older], more: true, nextCursor: 'new-cursor' })
  await refresh
  assert.deepEqual(view.state.messages, [parent, recent])
  assert.equal(view.requests.length, 1)
})

test('a scope switch invalidates older pages at unmount before focus cleanup', async () => {
  const previous = opened()
  const paging = previous.load({ before: previous.state.cursor })
  previous.dispose()
  assert.equal(previous.requests[0].options.signal.aborted, true)
  const next = opened('workspace-b')
  const refresh = next.load()
  previous.requests[0].resolve({ parent, replies: [older], more: false })
  await paging
  next.requests[0].reject(new ApiError(404))
  await refresh
  assert.deepEqual(previous.state.messages, [parent, recent])
  assert.deepEqual(next.state.messages, [])
  assert.equal(next.requests[0].options.query.orgId, 'workspace-b')
})

test('load all retries without the page limit and acknowledges the complete snapshot', async () => {
  const view = opened()
  const loadAll = view.load({ all: true })
  view.requests[0].reject(Error('Connection dropped'))
  await loadAll
  assert.deepEqual(view.state.messages, [parent, recent])
  assert.ok(view.state.error.all)
  const retry = view.load({ all: true })
  assert.equal(view.requests[1].options.query.limit, undefined)
  assert.equal(view.requests[1].options.query.before, undefined)
  view.requests[1].resolve(complete)
  await retry
  assert.deepEqual(view.state.messages, [parent, older, recent])
  assert.equal(view.state.cursor, null)
  assert.equal(view.requests[2].options.body.at, recent.createdAt)
  assert.equal(view.requests.length, 3)
})

test('an older page keeps its scroll policy through the data update and a refresh restores following', async () => {
  const view = opened()
  const paging = view.load({ before: view.state.cursor })
  assert.equal(view.state.keepHistoryPosition, true)
  view.requests[0].resolve({ parent, replies: [older], more: false })
  await paging
  assert.equal(view.state.keepHistoryPosition, true)
  const refresh = view.load()
  assert.equal(view.state.keepHistoryPosition, false)
  view.requests[1].resolve(complete)
  await refresh
})

test('medium thread history finishes with one request and retains the visible reply keys', async () => {
  const view = opened()
  const threadParent = { ...parent, replyCount: 120 }
  const recentPage = [recent, ...Array.from({ length: 29 }, (_, index) => ({ ...recent, id: 'recent-' + index }))]
  const earlier = Array.from({ length: 90 }, (_, index) => ({ ...older, id: 'older-' + index }))
  const visibleKey = recentPage[8].id
  const refresh = view.load()
  assert.equal(view.requests[0].options.query.limit, 30)
  view.requests[0].resolve({ parent: threadParent, replies: recentPage, more: true, nextCursor: 'older-cursor' })
  await refresh

  const paging = view.load({ before: view.state.cursor })
  assert.equal(view.requests[1].options.query.limit, undefined)
  assert.equal(view.requests[1].options.query.before, undefined)
  view.requests[1].resolve({ parent: threadParent, replies: [...earlier, ...recentPage] })
  await paging

  assert.equal(view.state.messages.length, 121)
  assert.equal(view.state.messages[99].id, visibleKey)
  assert.equal(view.state.keepHistoryPosition, true)
  assert.equal(view.state.cursor, null)
  assert.deepEqual(view.requests.map(request => request.path), ['/channels/thread', '/channels/thread', '/channels/read'])
})

test('a refresh racing load all still loads the full history and drops the stale response', async () => {
  const view = opened()
  const explicit = view.load({ all: true })
  const refresh = view.load()
  assert.equal(view.requests[1].options.query.limit, undefined)
  view.requests[1].resolve(complete)
  await refresh
  view.requests[0].resolve({ parent, replies: [older] })
  await explicit
  assert.deepEqual(view.state.messages, [parent, older, recent])
  assert.equal(view.requests[2].path, '/channels/read')
  assert.equal(view.requests[2].options.body.at, recent.createdAt)
  assert.equal(view.requests.length, 3)
})

test('the first unread reply stays unread across partial pages until it is loaded', async () => {
  const view = opened()
  const replies = Array.from({ length: 180 }, (_, i) => ({ id: String(i), createdAt: String(i).padStart(3, '0') }))
  replies[150].id = recent.id
  const root = { ...parent, replyCount: replies.length }
  for (const [start, end] of [[150,180], [100,150], [50,100], [0,50]]) {
    const load = view.load(end === 180 ? undefined : { before: view.state.cursor })
    const request = view.requests.at(-1)
    assert.equal(request.options.query.limit, end === 180 ? 30 : 50)
    request.resolve({ parent: root, replies: replies.slice(start,end), more: start > 0, nextCursor: String(start) })
    await load
    assert.deepEqual(view.state.messages.slice(1), replies.slice(start))
    assert.equal(view.requests.filter(r => r.path === '/channels/read').length, start ? 0 : 1)
  }
  assert.equal(view.state.messages[1].id, '0')
  assert.equal(view.requests.at(-1).options.body.at, '179')
})

test('sending after a full first window refreshes once and retains the oldest reply', async () => {
  const view = opened()
  const replies = [recent, ...Array.from({ length: 30 }, (_, i) => ({ id: String(i), createdAt: String(i) }))]
  const first = view.load()
  view.requests[0].resolve({ parent, replies: replies.slice(0, 30), more: true, nextCursor: 'c' })
  await first
  const sent = view.load({ sent: true })
  const request = view.requests.at(-1)
  assert.ok(request.options.query.limit >= 31)
  request.resolve({ parent, replies, more: true, nextCursor: 'c' })
  await sent
  assert.deepEqual(view.state.messages, [parent, ...replies])
  assert.equal(view.requests.length, 2)
})

test('a 31-reply thread fits in one authorized request and clears its single unread reply', async () => {
  const view = opened('workspace-a', 31)
  const load = view.load()
  const limit = view.requests[0].options.query.limit
  assert.ok(limit >= 31 && limit <= 50)
  const replies = Array.from({ length: 31 }, (_, i) => ({ ...recent, id: String(i) }))
  view.requests[0].resolve({ parent, replies, more: false })
  await load
  assert.equal(view.state.messages.length, 32)
  assert.equal(view.requests[1].options.body.at, recent.createdAt)
})

test('concurrent arrivals after sending cannot hide the sent reply behind a failed full reload', async () => {
  const view = opened()
  const load = view.load({ sent: true })
  const replies = [{ ...recent, id: 'sent' }, { ...recent, id: 'incoming' }]
  view.requests[0].resolve({ parent, replies, more: true, nextCursor: 'new' })
  await Promise.resolve()
  view.requests[1]?.reject(Error('offline'))
  await load
  assert.deepEqual(view.state.messages, [parent, ...replies])
  assert.equal(view.state.cursor, 'new')
  assert.equal(view.requests.length, 1)
})

for (const count of [100, 101, 1000]) {
  test('one unread reply in ' + count + ' opens immediately and clears only after full coverage', async () => {
    const status = deferred()
    const view = opened('workspace-a', count, options => {
      assert.equal(options.query.limit, 1)
      return status.promise
    })
    const replies = Array.from({ length: count }, (_, i) => ({ ...recent, id: String(i) }))
    replies[count - 30].id = recent.id
    const load = view.load()
    assert.equal(view.requests[0].options.query.limit, 30)
    view.requests[0].resolve({ parent, replies: replies.slice(-30), more: true, nextCursor: 'c' })
    await Promise.resolve()
    assert.equal(view.state.messages.length, 31)
    assert.equal(view.requests.length, 1)
    status.resolve({ threads: [{ parent, unread: true }] })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(view.requests[1]?.path, '/channels/thread')
    assert.equal(view.requests[1].options.query.limit, undefined)
    view.requests[1].resolve({ parent, replies })
    await load
    assert.equal(view.state.messages.length, count + 1)
    assert.equal(view.requests[2].options.body.at, recent.createdAt)
  })
}

test('a late directory response cannot open history under a new credential', async () => {
  const status = deferred()
  const view = opened('workspace-a', 100, () => status.promise)
  const load = view.load()
  view.requests[0].resolve({ parent, replies: [recent], more: true, nextCursor: 'c' })
  await Promise.resolve()
  view.replaceToken('B')
  status.resolve({ threads: [{ parent, unread: true }] })
  await load
  assert.equal(view.requests.length, 1)
})

test('a sent reply displaced by a burst triggers recovery after the latest page is visible', async () => {
  const view = opened()
  const load = view.load({ sent: true, message: { id: 'sent', parentId: parent.id, mine: true } })
  const replies = Array.from({ length: 32 }, (_, i) => ({ ...recent, id: String(i) }))
  view.requests[0].resolve({ parent, replies, more: true, nextCursor: 'c' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(view.state.messages.length, 33)
  assert.equal(view.requests[1]?.path, '/channels/thread')
  view.requests[1].resolve({ parent, replies: [{ ...older, id: 'sent' }, ...replies] })
  await load
  assert.equal(view.state.messages[1].id, 'sent')
})

test('a read thread stays paged and a denied directory check clears the visible window', async () => {
  for (const denied of [false, true]) {
    const view = opened('workspace-a', 1000, async () => {
      if (denied) throw new ApiError(403)
      return { threads: [{ parent, unread: false }] }
    })
    const load = view.load()
    view.requests[0].resolve({ parent, replies: [recent], more: true, nextCursor: 'c' })
    await load
    assert.deepEqual(view.state.messages, denied ? [] : [parent, recent])
    assert.equal(view.requests.length, 1)
  }
})

test('unread history failure preserves the newest page without a receipt', async () => {
  const view = opened('workspace-a', 1000, async () => ({ threads: [{ parent, unread: true }] }))
  const load = view.load()
  view.requests[0].resolve({ parent, replies: [recent], more: true, nextCursor: 'c' })
  await new Promise(resolve => setImmediate(resolve))
  view.requests[1].reject(Error('offline'))
  await load
  assert.deepEqual(view.state.messages, [parent, recent])
  assert.equal(view.state.error.all, true)
  assert.equal(view.requests.length, 2)
})

for (const kind of ['send', 'scroll']) {
  test(kind + ' during unread lookup still completes the thread', async () => {
    const status = deferred()
    const view = opened('workspace-a', 1000, () => status.promise)
    const first = view.load()
    const root = { ...parent, replyCount: 1000 }
    view.requests[0].resolve({ parent: root, replies: [recent], more: true, nextCursor: 'c' })
    await Promise.resolve()
    const changed = view.load(kind === 'send' ? { sent: true } : { before: 'c' })
    view.requests[1].resolve({ parent: root, replies: [kind === 'send' ? recent : older], more: true, nextCursor: 'd' })
    status.resolve({ threads: [{ parent, unread: true }] })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(view.requests[2]?.path, '/channels/thread')
    view.requests[2].resolve(complete)
    await Promise.all([first, changed])
    assert.equal(view.requests.at(-1).options.body.at, recent.createdAt)
  })
}

test('a displaced server-confirmed reply stays visible if recovery fails', async () => {
  const view = opened()
  const sent = { ...older, id: 'sent', parentId: parent.id, mine: true, body: 'sent text' }
  const load = view.load({ sent: true, messageId: sent.id, message: sent })
  view.requests[0].resolve({ parent, replies: [recent], more: true, nextCursor: 'c' })
  await new Promise(resolve => setImmediate(resolve))
  view.requests[1].reject(Error('offline'))
  await load
  assert.equal(view.state.preview?.body, 'sent text')
  assert.equal(view.requests.length, 2)
})

test('an absent room summary still recovers 100 replies without downloading the first window twice', async () => {
  const view = opened('workspace-a', 100, async () => ({ threads: [] }))
  const root = { ...parent, replyCount: 100 }
  const replies = Array.from({ length: 100 }, (_, index) => ({ ...recent, id: String(index) }))
  replies[70].id = recent.id
  const load = view.load()
  for (const [i, start, end] of [[0, 70, 100], [1, 20, 70], [2, 0, 20]]) {
    assert.equal(view.requests[i].options.query.limit, i ? 50 : 30)
    assert.equal(view.requests[i].options.query.before, i ? String(end) : undefined)
    view.requests[i].resolve({ parent: root, replies: replies.slice(start, end), more: start > 0, nextCursor: String(start) })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(view.state.messages.slice(1), replies.slice(start))
  }
  await load
  assert.equal(view.requests[3].path, '/channels/read')
})

test('an arrival after sending is acknowledged only once the unseen gap is loaded', async () => {
  const view = opened('workspace-a', 1000, async () => ({ threads: [{ parent, unread: true }] }))
  const sent = { ...older, parentId: parent.id, mine: true }
  const load = view.load({ sent: true, message: sent })
  view.requests[0].resolve({ parent, replies: [sent, recent], more: true, nextCursor: 'c' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(view.requests[1]?.path, '/channels/thread')
  assert.deepEqual(view.state.messages, [parent, sent, recent])
  view.requests[1].resolve({ parent, replies: [{ ...older, id: 'gap' }, sent, recent] })
  await load
  assert.equal(view.requests[2].options.body.at, recent.createdAt)
})
