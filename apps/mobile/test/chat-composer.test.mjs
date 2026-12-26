import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ts = require('typescript')

function compile(path) {
  const fileName = fileURLToPath(new URL(path, import.meta.url))
  const { outputText } = ts.transpileModule(readFileSync(fileName, 'utf8'), {
    fileName,
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  })
  return new Function('exports', 'require', outputText)
}

const defineComposer = compile('../src/components/ChatComposer.tsx')
const chat = {}
compile('../src/lib/chat.ts')(chat, require)

const jpeg = i => ({ name: i + '.jpg', type: 'image/jpeg', uri: 'file:///cache/' + i + '.jpg' })
const attachCount = 10

function composer({ count = attachCount, thread = 'parent', both = true } = {}) {
  let draft = { text: 'First draft', id: 'tmp-fixture', both, files: Array.from({ length: count }, (_, i) => jpeg(i)) }
  const props = { org: 'workspace', channel: 'b:room', thread, sent: () => { sent++ } }
  const session = { token: 'token', orgId: props.org, me: { userId: 'user' } }
  const uploads = []
  const files = new Map()
  const posts = []
  const messages = new Map()
  let sent = 0
  let random = 0
  let failAt = -1
  let loseUploadResponse = false
  let losePostResponse = false
  let onUpload
  let onPost
  let uploaded = 0
  const hooks = []
  let index = 0
  let focused = false
  let focusEffect
  let focusCleanup
  const layoutEffects = []
  const element = (type, props) => ({ type, props })
  const slot = init => {
    const i = index++
    return hooks[i] ?? (hooks[i] = init())
  }
  const memo = (value, deps) => {
    const state = slot(() => ({}))
    if (!state.deps || deps.some((dep, i) => !Object.is(dep, state.deps[i]))) {
      state.deps = deps
      state.value = value()
    }
    return state.value
  }
  const react = {
    useCallback: (callback, deps) => memo(() => callback, deps),
    useMemo: memo,
    useLayoutEffect: (effect, deps) => {
      const state = slot(() => ({}))
      memo(() => layoutEffects.push(() => {
        state.cleanup?.()
        state.cleanup = effect()
      }), deps)
    },
    useRef: initial => slot(() => ({ current: initial })),
    useState: initial => {
      const state = slot(() => ({ value: initial }))
      return [state.value, value => { state.value = value }]
    },
  }

  class ApiError extends Error {
    constructor(status, message) { super(message); this.status = status }
  }
  class Api {
    constructor({ token }) { this.token = token }
    async request(path, { body, method }) {
      assert.equal(path, '/channels/messages')
      assert.equal(method, 'POST')
      assert.equal(this.token(), session.token)
      posts.push(body)
      await onPost?.()
      const key = JSON.stringify([body.orgId, session.me.userId, body.clientId])
      if (messages.has(key)) return messages.get(key)
      const attached = body.files.map(id => files.get(id))
      if (attached.some(file => !file)) throw new ApiError(409, 'A file in this message is no longer there. Attach it again.')
      assert(attached.every(file => file.token === session.token && file.org === body.orgId && file.channel === body.channel))
      const message = { body, names: attached.map(({ file }) => file.name) }
      messages.set(key, message)
      for (const id of body.files) files.delete(id)
      if (losePostResponse) {
        losePostResponse = false
        throw Error('Post response lost')
      }
      return message
    }
  }
  session.api = new Api({ token: () => session.token })
  const modules = {
    react,
    'react/jsx-runtime': { jsx: element, jsxs: element, Fragment: 'Fragment' },
    'react-native': {
      ...Object.fromEntries(['Image', 'Pressable', 'ScrollView', 'Switch', 'Text', 'TextInput', 'View'].map(name => [name, name])),
      StyleSheet: { create: x => x },
    },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ bottom: 8 }) },
    'expo-router': { useFocusEffect: callback => {
      if (focusEffect === callback) return
      focusEffect = callback
      if (focused) layoutEffects.push(() => { focusCleanup?.(); focusCleanup = focusEffect() })
    } },
    'expo-crypto': { randomUUID: () => String(++random) },
    '@honmaru/core': { Api, ApiError },
    '../lib/chat': chat,
    '../lib/chatFiles': {
      pick: async () => [jpeg('picked')],
      upload: async (token, org, channel, file) => {
        uploads.push(file.name)
        await onUpload?.(file)
        const id = 'f_' + (++uploaded).toString(16).padStart(24, '0')
        const record = { token, org, channel, file }
        if (file.name === failAt + '.jpg') {
          failAt = -1
          if (loseUploadResponse) files.set(id, record)
          throw Error('Upload failed')
        }
        files.set(id, record)
        return id
      },
    },
    '../lib/drafts': {
      loadDraft: async () => draft && JSON.stringify(draft),
      saveDraft: async (_org, _box, json) => {
        draft = json ? JSON.parse(json) : null
        if (draft) assert.deepEqual(Object.keys(draft).sort(), ['both', 'files', 'id', 'text'])
      },
    },
    '../lib/session': { API_BASE: 'https://synthetic.invalid', useSession: () => session },
  }
  const exports = {}
  defineComposer(exports, name => {
    assert(name in modules, 'Unexpected composer dependency ' + name)
    return modules[name]
  })
  function render() {
    index = 0
    const tree = exports.ChatComposer(props)
    for (const effect of layoutEffects.splice(0)) effect()
    return tree
  }
  function find(node, predicate) {
    if (Array.isArray(node)) return node.map(child => find(child, predicate)).find(Boolean)
    if (!node?.props) return
    return predicate(node) ? node : find(node.props.children, predicate)
  }
  const blur = () => { focused = false; focusCleanup?.(); focusCleanup = undefined }
  const focus = async () => {
    render()
    focused = true
    focusCleanup = focusEffect()
    await Promise.resolve()
    render()
  }
  return {
    files, messages, posts, uploads, props, session, blur, focus, render,
    savedDraft: () => draft,
    sent: () => sent,
    error: () => find(render(), x => x.props.accessibilityRole === 'alert')?.props.children,
    fail: (at, lost = false) => { failAt = at; loseUploadResponse = lost },
    losePost: () => { losePostResponse = true },
    onUpload: hook => { onUpload = hook },
    onPost: hook => { onPost = hook },
    denyPost: () => { onPost = () => { throw new ApiError(403, 'No access') } },
    pressSend: () => find(render(), x => x.type === 'Pressable' && x.props.children?.props?.children === 'Send').props.onPress,
    edit: text => find(render(), x => x.type === 'TextInput').props.onChangeText(text),
    toggle: both => find(render(), x => x.type === 'Switch').props.onValueChange(both),
    remove: name => find(render(), x => x.props.accessibilityLabel === 'Remove ' + name).props.onPress(),
  }
}

const names = (start = 0, end = attachCount) => Array.from({ length: end - start }, (_, i) => jpeg(start + i).name)
const turn = () => new Promise(resolve => setImmediate(resolve))
async function send(fixture) {
  fixture.pressSend()()
  await turn()
}

test('retries the failed photo and remaining photos in original order', async t => {
  for (const index of [0, 5, 9]) {
    await t.test('failure at photo ' + (index + 1), async () => {
      const fixture = composer()
      await fixture.focus()
      fixture.fail(index, true)
      await send(fixture)
      assert.equal(fixture.error(), 'Upload failed')
      assert.equal(fixture.posts.length, 0)
      assert.deepEqual(fixture.uploads.splice(0), names(0, index + 1))
      await send(fixture)
      assert.deepEqual(fixture.uploads, names(index))
      assert.deepEqual([...fixture.messages.values()][0].names, names())
      assert.equal(fixture.posts[0].parentId, 'parent')
      assert.equal(fixture.posts[0].alsoChannel, true)
      assert.equal(fixture.posts[0].clientId, 'tmp-fixture')
      assert.equal(fixture.sent(), 1)
    })
  }
})

test('healthy photo-only room send uploads once', async () => {
  const fixture = composer({ count: 1, thread: null })
  await fixture.focus()
  fixture.edit('')
  await send(fixture)
  assert.deepEqual(fixture.uploads, ['0.jpg'])
  assert.equal(fixture.posts[0].body, '')
  assert.equal(fixture.posts[0].parentId, undefined)
  assert.equal(fixture.sent(), 1)
})

test('retry after changes uploads every remaining file', async t => {
  const cases = {
    text: async f => f.edit('edited'),
    threadSwitch: async f => f.toggle(false),
    fileRemoval: async f => f.remove('0.jpg'),
    blur: async f => { f.blur(); await f.focus() },
    session: async f => { f.session.token = 'new-token'; f.render(); await turn() },
    account: async f => { f.session.me = { userId: 'another' }; f.render(); await turn() },
    workspace: async f => { f.props.org = 'other-workspace'; f.render(); await turn() },
    channel: async f => { f.props.channel = 'b:other'; f.render(); await turn() },
    thread: async f => { f.props.thread = 'another-parent'; f.render(); await turn() },
  }
  for (const [name, change] of Object.entries(cases)) {
    await t.test(name, async () => {
      const fixture = composer({ count: 2 })
      await fixture.focus()
      fixture.fail(1)
      await send(fixture)
      fixture.uploads.length = 0
      await change(fixture)
      await send(fixture)
      assert.deepEqual(fixture.uploads, name === 'fileRemoval' ? ['1.jpg'] : ['0.jpg', '1.jpg'])
      assert.equal(fixture.sent(), 1)
    })
  }
})

test('an expired receipt is ignored before retry', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const fixture = composer({ count: 2 })
  await fixture.focus()
  fixture.fail(1)
  await send(fixture)
  fixture.uploads.length = 0
  t.mock.timers.tick(60 * 60 * 1000)
  await send(fixture)
  assert.deepEqual(fixture.uploads, ['0.jpg', '1.jpg'])
  assert.equal(fixture.posts.length, 1)
})

test('a server-deleted upload is refreshed once using the same message ID', async () => {
  const fixture = composer({ count: 2 })
  await fixture.focus()
  fixture.fail(1)
  await send(fixture)
  fixture.files.clear()
  fixture.uploads.length = 0
  await send(fixture)
  assert.deepEqual(fixture.uploads, ['1.jpg', '0.jpg', '1.jpg'])
  assert.deepEqual(fixture.posts.map(post => post.clientId), ['tmp-fixture', 'tmp-fixture'])
  assert.deepEqual([...fixture.messages.values()][0].names, ['0.jpg', '1.jpg'])
})

test('lost message response re-uploads and the same client ID deduplicates the post', async () => {
  const fixture = composer({ count: 2 })
  await fixture.focus()
  fixture.fail(1)
  await send(fixture)
  fixture.losePost()
  await send(fixture)
  assert.equal(fixture.error(), 'Post response lost')
  fixture.uploads.length = 0
  await send(fixture)
  assert.deepEqual(fixture.uploads, ['0.jpg', '1.jpg'])
  assert.deepEqual(fixture.posts.map(post => post.clientId), ['tmp-fixture', 'tmp-fixture'])
  assert.equal(fixture.messages.size, 1)
  assert.equal(fixture.sent(), 1)
})

test('an upload finishing after blur and refocus cannot post or seed the retry', async () => {
  const fixture = composer({ count: 2 })
  await fixture.focus()
  let finishUpload
  fixture.onUpload(() => new Promise(resolve => { finishUpload = resolve }))
  fixture.pressSend()()
  fixture.blur()
  await fixture.focus()
  finishUpload()
  fixture.onUpload(undefined)
  await turn()
  assert.deepEqual(fixture.uploads.splice(0), ['0.jpg'])
  assert.equal(fixture.posts.length, 0)
  await send(fixture)
  assert.deepEqual(fixture.uploads, ['0.jpg', '1.jpg'])
  assert.equal(fixture.sent(), 1)
})

test('a permission denial does not trigger a second message request', async () => {
  const fixture = composer({ count: 2 })
  await fixture.focus()
  fixture.fail(1)
  await send(fixture)
  fixture.denyPost()
  await send(fixture)
  assert.equal(fixture.error(), 'No access')
  assert.equal(fixture.posts.length, 1)
  assert.equal(fixture.messages.size, 0)
  fixture.onPost(undefined)
  fixture.uploads.length = 0
  await send(fixture)
  assert.deepEqual(fixture.uploads, ['0.jpg', '1.jpg'])
  assert.equal(fixture.sent(), 1)
})

test('a receipt expiring during retry is refreshed before the message request', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const fixture = composer({ count: 2 })
  await fixture.focus()
  fixture.fail(1)
  await send(fixture)
  fixture.uploads.length = 0
  fixture.onUpload(() => {
    fixture.onUpload(undefined)
    t.mock.timers.tick(60 * 60 * 1000)
  })
  await send(fixture)
  assert.deepEqual(fixture.uploads, ['1.jpg', '0.jpg', '1.jpg'])
  assert.equal(fixture.posts.length, 1)
  assert.equal(fixture.sent(), 1)
})

test('rapid taps and an account change cannot post an in-flight upload', async () => {
  const fixture = composer({ count: 1 })
  await fixture.focus()
  let finishUpload
  fixture.onUpload(() => new Promise(resolve => { finishUpload = resolve }))
  const tap = fixture.pressSend()
  tap()
  // Dispatch another tap from the same React render before disabled is committed.
  tap()
  assert.deepEqual(fixture.uploads, ['0.jpg'])
  fixture.session.token = 'replacement'
  fixture.render()
  await turn()
  finishUpload()
  fixture.onUpload(undefined)
  await turn()
  assert.equal(fixture.posts.length, 0)
  await send(fixture)
  assert.deepEqual(fixture.uploads, ['0.jpg', '0.jpg'])
  assert.equal(fixture.sent(), 1)
})

test('a successful post finishing after refocus clears the same saved draft', async () => {
  const fixture = composer({ count: 1 })
  await fixture.focus()
  let finishPost
  fixture.onPost(() => new Promise(resolve => { finishPost = resolve }))
  await send(fixture)
  fixture.blur()
  await fixture.focus()
  finishPost()
  await turn()
  assert.equal(fixture.sent(), 1)
  assert.equal(fixture.posts.length, 1)
  assert.deepEqual(fixture.uploads, ['0.jpg'])
  assert.equal(fixture.savedDraft(), null)
})
