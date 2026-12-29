import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { test } from 'vitest'
import * as paging from '../../../apps/mobile/src/lib/threadHistory'
import { Api, ApiError } from '../src/api'

const source = readFileSync(new URL('../../../apps/mobile/src/app/c/[channel].tsx', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source + '\nexport { ChannelConversation }', {
  compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})

const message = id => ({ id, createdAt: id, files: [], replyCount: 1 })
const flush = () => new Promise(resolve => setImmediate(resolve))

function roomHarness({ ignoreAbort = false } = {}) {
  const reads = []
  const receipts = []
  const api = new Api({ base: 'https://fixture.invalid', fetch(url, init) {
    const { pathname, searchParams } = new URL(url)
    if (init.method === 'POST') {
      assert.equal(pathname, '/channels/read')
      receipts.push({ body: JSON.parse(init.body), signal: init.signal })
      return Promise.resolve(new Response('{}'))
    }
    return new Promise((resolve, reject) => {
      reads.push({
        pathname, query: Object.fromEntries(searchParams), signal: init.signal,
        answer: body => resolve(new Response(JSON.stringify(body))),
        fail: () => reject(new Error('Connection lost')),
      })
      if (!ignoreAbort) init.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
    })
  } })

  let active
  const createElement = (type, props, ...children) => ({ type, props, children })
  const react = {
    useMemo: fn => fn(), useLayoutEffect: () => {},
    useState(initial) {
      const room = active
      const i = room.index++
      if (i === room.hooks.length) room.hooks.push(initial)
      return [room.hooks[i], next => {
        room.hooks[i] = typeof next === 'function' ? next(room.hooks[i]) : next
      }]
    },
    useRef(initial) {
      const i = active.index++
      if (i === active.hooks.length) active.hooks.push({ current: initial })
      return active.hooks[i]
    },
    useCallback(callback, deps) {
      const i = active.index++
      const memo = active.hooks[i]
      if (memo?.deps.every((dep, index) => Object.is(dep, deps[index]))) return memo.callback
      active.hooks[i] = { callback, deps }
      return callback
    },
  }
  const session = { api, token: 'a', isCurrentToken: token => token === 'a' }
  const imports = {
    react,
    '@shopify/flash-list': { FlashList: 'FlashList' },
    'expo-router': { Stack: { Screen: 'Screen' }, useFocusEffect: effect => { active.effect = effect } },
    'react-native': {
      AppState: { addEventListener(_, listener) {
        const room = active
        room.appState = listener
        return { remove() { room.appState = undefined } }
      } },
      StyleSheet: { create: styles => styles }, Platform: { OS: 'ios' },
      Pressable: 'Pressable',
    },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ bottom: 0 }) },
    '../../components/ChatComposer': { ChatComposer: 'ChatComposer' },
    '../../lib/threadHistory': paging,
    '@honmaru/core': { ApiError },
    '../../lib/session': { useSession: () => session },
  }
  const exports = {}
  new Function('exports', 'require', 'React', outputText)(exports, name => imports[name] ?? {}, { createElement })

  function render(room) {
    active = room
    room.index = 0
    const tree = exports.ChannelConversation({ here: 'workspace', channel: room.channel })
    if (room.focused && room.effect !== room.lastEffect) {
      room.cleanup?.()
      room.lastEffect = room.effect
      room.cleanup = room.effect()
    }
    room.list = tree.children.find(node => node?.type === 'FlashList').props
    room.error = tree.children.find(node => node?.children?.includes(' · Retry'))
    room.composer = tree.children.find(node => node?.type === 'ChatComposer')?.props
    room.back = tree.children.flatMap(node => node?.children ?? []).find(node => node?.props?.testID === 'thread-back')?.props.onPress
  }
  return {
    reads, receipts, render,
    open(channel) {
      const room = { channel, hooks: [], focused: true }
      render(room)
      return room
    },
    blur(room) {
      room.focused = false
      room.cleanup()
    },
  }
}

test('room blur aborts the obsolete read and an old refresh cannot restart it', async () => {
  const app = roomHarness()
  const old = app.open('old')
  const refresh = old.composer.sent
  app.blur(old)
  const current = app.open('current')
  refresh()

  assert.equal(app.reads[0].signal?.aborted, true)
  assert.equal(app.reads.length, 2)
  assert.equal(app.reads[1].signal.aborted, false)
  app.reads[1].answer({ messages: [message('current')], more: false })
  await flush()
  app.render(current)
  assert.deepEqual(current.list.data.map(row => row.id), ['current'])
  assert.deepEqual(app.receipts, [{
    body: { orgId: 'workspace', channel: 'current', thread: null, at: 'current' },
    signal: undefined,
  }])
  app.blur(current)
  app.render(old)
  assert.equal(old.error, undefined)
  assert.equal(old.appState, undefined)
})

test('a late completion cannot replace the active page when transport ignores abort', async () => {
  const app = roomHarness({ ignoreAbort: true })
  const room = app.open('room')
  room.appState('background')
  assert.equal(app.reads.length, 1)
  room.appState('active')
  assert.equal(app.reads[0].signal?.aborted, true)
  app.reads[0].answer({ messages: [message('obsolete')], more: false })
  await flush()
  app.render(room)
  assert.deepEqual(room.list.data, [])
  assert.equal(app.receipts.length, 0)

  app.reads[1].answer({ messages: [message('latest')], more: true })
  await flush()
  app.render(room)
  room.list.onStartReached()
  assert.deepEqual(app.reads[2].query, { orgId: 'workspace', channel: 'room', before: 'latest', beforeId: 'latest' })
  app.reads[2].answer({ messages: [message('older')], more: false })
  await flush()
  app.render(room)
  assert.deepEqual(room.list.data.map(row => row.id), ['older', 'latest'])
  assert.equal(app.receipts.length, 1)
})

test('leaving a thread cancels its read and a real current-room error can be retried', async () => {
  const app = roomHarness()
  const room = app.open('room')
  app.reads[0].answer({ messages: [message('root')], more: false })
  await flush()
  app.render(room)
  const row = room.list.renderItem({ item: room.list.data[0] })
  row.children.find(node => node?.props?.testID === 'thread-replies').props.onPress()
  app.render(room)
  assert.equal(app.reads[1].pathname, '/channels/thread')
  assert.equal(app.reads[1].query.messageId, 'root')
  room.back()
  app.render(room)
  assert.equal(app.reads[1].signal?.aborted, true)
  app.reads[2].fail()
  await flush()
  app.render(room)
  assert.equal(room.error.children[0], 'Connection lost')
  room.error.props.onPress()
  app.reads[3].answer({ messages: [message('recovered')], more: false })
  await flush()
  app.render(room)
  assert.equal(room.error, undefined)
  assert.deepEqual(room.list.data.map(row => row.id), ['recovered'])
  assert.equal(app.receipts.length, 2)
})
