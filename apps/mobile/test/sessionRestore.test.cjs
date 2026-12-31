const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { resolve } = require('node:path')
const { setImmediate: flush, setTimeout: wait } = require('node:timers/promises')
const { test } = require('node:test')
const root = resolve(__dirname, '../../..')
const ts = createRequire(resolve(root, 'packages/core/package.json'))('typescript')
function compile(path, dependencies, revision) {
  const source = revision
    ? execFileSync('git', ['-C', root, 'show', revision + ':' + path], { encoding: 'utf8' })
    : readFileSync(resolve(root, path), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    fileName: path,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  })
  const exports = {}
  const requireModule = (name) => {
    assert.ok(Object.hasOwn(dependencies, name), name)
    return dependencies[name]
  }
  new Function('exports', 'require', outputText)(exports, requireModule)
  return exports
}

const tokenKey = 'honmaru.session'
const orgKey = 'honmaru.org'
const pushKey = 'honmaru.pushToken'
const profile = (userId) => ({ userId, orgId: userId, orgs: [{ id: userId }] })
const ok = (userId) => Response.json(profile(userId))
const denied = (status) => Response.json({}, { status })

function mount(t, { fetchPlan, revision, post, device = () => 'phone', nativeReset, beforeStoreRead, readDelay = 0, initialState = 'active', beforeStoreWrite, beforeStoreDelete, unregisterDevice = async () => Response.json({ ok: true }) }) {
  const store = new Map([[tokenKey, 'A'], [orgKey, 'A'], [pushKey, post ? 'phone' : 'old-device']])
  const calls = []
  const removals = []
  const push = []
  const state = []
  const effects = []
  let listener, rotate
  let hook = 0
  let draftClears = 0
  let value
  let confirmed
  const confirmation = new Promise(resolve => { confirmed = resolve })
  const core = compile('packages/core/src/api.ts', {
    '../../protocol/src/v2': compile('packages/protocol/src/v2.ts', {}, revision),
  }, revision)
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/devices') && init.method === 'POST') return post(init.headers['x-session-token'])
    if (url === 'https://synthetic.invalid/devices' && init.method === 'DELETE') {
      removals.push({ token: init.headers['x-session-token'], signal: init.signal })
      return unregisterDevice(init.headers['x-session-token'])
    }
    assert.equal(url, 'https://synthetic.invalid/me')
    calls.push({ token: init.headers['x-session-token'], signal: init.signal })
    return fetchPlan(calls.length, init)
  })
  const secureStore = {
    getItemAsync: async (key) => {
      if (beforeStoreRead) await beforeStoreRead(key)
      if (readDelay) await wait(readDelay)
      return store.get(key) ?? null
    },
    setItemAsync: async (key, entry) => {
      if (beforeStoreWrite) await beforeStoreWrite(key, entry)
      store.set(key, entry)
    },
    deleteItemAsync: async (key) => {
      if (beforeStoreDelete && await beforeStoreDelete(key) === 'drop') return
      store.delete(key)
    },
  }
  const realPush = compile('apps/mobile/src/lib/push.ts', {
    '@honmaru/core': core,
    'expo-device': { isDevice: Boolean(post) },
    'expo-notifications': { setNotificationHandler() {}, getPermissionsAsync: async () => ({ status: 'granted' }),
      addPushTokenListener(fn) { rotate = data => fn({ data }); return { remove() {} } },
      getDevicePushTokenAsync: async () => ({ data: device() }), setNotificationChannelAsync: async () => {},
      unregisterForNotificationsAsync: nativeReset, AndroidImportance: { HIGH: 5 } },
    'expo-secure-store': secureStore,
    'react-native': { Platform: { OS: 'android' } },
    'expo-application': {},
  }, revision)
  const { SessionProvider } = compile('apps/mobile/src/lib/session.tsx', {
    '@honmaru/core': core,
    'react': {
      createContext: () => ({ Provider: 'provider' }),
      useCallback: (fn) => fn,
      useEffect: (effect) => { if (!value) effects.push(effect) },
      useRef: (current) => state[hook++] ??= { current },
      useState: (initial) => {
        const index = hook++
        if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial
        return [state[index], (next) => {
          state[index] = typeof next === 'function' ? next(state[index]) : next
          render()
        }]
      },
    },
    'react/jsx-runtime': { jsx: (_, props) => { value = props.value; if (value.me) confirmed(value.me) } },
    'react-native': {
      AppState: {
        currentState: initialState,
        addEventListener: (_, handle) => { listener = handle; return { remove: () => { listener = null } } },
      },
    },
    'expo-constants': { default: { expoConfig: { extra: { apiBase: 'https://synthetic.invalid' } } } },
    'expo-secure-store': secureStore,
    './push': post ? realPush : {
      registerForPush: async () => {
        push.push(value.me.userId)
        store.set(pushKey, 'device-' + value.me.userId)
      },
      retryPushRegistration: realPush.retryPushRegistration,
      unregisterPush: realPush.unregisterPush,
      watchPushToken: () => {},
    },
    './drafts': { clearDrafts: async () => { draftClears += 1 } },
  }, revision)
  function render() {
    hook = 0
    SessionProvider({ children: null })
  }
  render()
  const cleanups = effects.map(effect => effect())
  t.after(() => cleanups.forEach(cleanup => cleanup?.()))
  return {
    calls, removals, store, push, confirmation,
    rotate(data) { const stop = realPush.watchPushToken(value.api); rotate(data); stop() },
    get value() { return value },
    get draftClears() { return draftClears },
    emit: (...states) => states.forEach(next => listener?.(next)),
  }
}

test('foreground replaces a stalled /me once and drops its late denial', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let finishOld
  const oldBody = new Promise(resolve => { finishOld = resolve })
  const app = mount(t, {
    fetchPlan: n => n === 1 ? { ok: false, status: 401, headers: new Headers(), text: () => oldBody } : ok('A'),
  })
  await flush()
  assert.equal(app.value.me, null)
  assert.equal(app.value.orgId, null)
  app.emit('active', 'inactive', 'active')
  assert.equal(app.calls.length, 1)
  app.emit('background', 'inactive', 'active', 'active', 'background', 'active')
  t.mock.timers.tick(100)
  await flush()
  assert.equal(app.calls.length, 2)
  assert.equal(app.calls[0].signal?.aborted, true)
  assert.equal(app.calls[1].token, 'A')
  assert.equal(app.value.me.userId, 'A')
  assert.equal(app.value.orgId, 'A')
  finishOld('{}')
  await flush()
  assert.equal(app.store.get(tokenKey), 'A')
  assert.deepEqual(app.push, ['A'])
})

test('current 401 and 409 win over a superseded success', async (t) => {
  for (const status of [401, 409]) {
    await t.test(String(status), async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      let finish
      const old = new Promise(resolve => { finish = resolve })
      const app = mount(t, { fetchPlan: n => n === 1 ? old : denied(status) })
      await flush()
      app.emit('background', 'active')
      t.mock.timers.tick(100)
      await flush()
      finish(ok('A'))
      await flush()
      assert.equal(app.value.token, null)
      assert.equal(app.value.me, null)
      assert.equal(app.value.orgId, null)
      assert.equal(app.store.has(tokenKey), false)
      assert.deepEqual(app.push, [])
    })
  }
})

test('a slow request survives inactive/active and a confirmed session stays confirmed', async (t) => {
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const app = mount(t, { fetchPlan: () => pending })
  await flush()
  app.emit('active', 'inactive', 'active')
  finish(ok('A'))
  await flush()
  app.emit('inactive', 'background', 'inactive', 'active', 'active')
  assert.equal(app.calls.length, 1)
  assert.equal(app.value.me.userId, 'A')
  assert.deepEqual(app.push, ['A'])
})

test('foreground accelerates pending backoff once; repeated toggles keep the next delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = mount(t, { fetchPlan: async n => {
    if (n <= 2) throw new TypeError('offline')
    return ok('A')
  } })
  await flush()
  app.emit('inactive', 'active')
  await flush()
  assert.equal(app.calls.length, 1)
  app.emit('background', 'active')
  await flush()
  for (let i = 0; i < 5; i++) app.emit('background', 'active')
  await flush()
  assert.equal(app.value.token, 'A')
  assert.equal(app.value.orgId, null)
  assert.equal(app.calls.length, 2)
  t.mock.timers.tick(9_999)
  await flush()
  assert.equal(app.calls.length, 2)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(app.calls.length, 3)
  assert.equal(app.value.me.userId, 'A')
})

test('an unresponsive request still times out and retries without a foreground event', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = mount(t, { fetchPlan: n => n === 1 ? new Promise(() => {}) : ok('A') })
  await flush()
  t.mock.timers.tick(15_000)
  await flush()
  assert.equal(app.calls[0].signal?.aborted, true)
  assert.equal(app.value.token, 'A')
  t.mock.timers.tick(2_999)
  await flush()
  assert.equal(app.calls.length, 1)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(app.calls.length, 2)
  assert.equal(app.value.me.userId, 'A')
})

test('sign-out fences /me while push removal still has the departing session', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let finishOld, finishSignOut
  const pending = new Promise(resolve => { finishOld = resolve })
  const unregistering = new Promise(resolve => { finishSignOut = resolve })
  const app = mount(t, {
    fetchPlan: n => n === 1 ? pending : ok('A'),
    unregisterDevice: () => unregistering,
  })
  await flush()
  const leaving = app.value.signOut()
  const signingIn = app.value.signIn('A', 'A')
  await flush()
  t.mock.timers.tick(4999)
  finishOld(denied(401))
  app.emit('background', 'active')
  await flush()
  assert.equal(app.value.token, 'A')
  assert.equal(app.value.me, null)
  assert.equal(app.value.orgId, null)
  assert.equal(app.store.get(tokenKey), 'A')
  assert.equal(app.store.get(pushKey), 'old-device')
  assert.equal(app.calls.length, 1)
  assert.equal(app.calls[0].signal?.aborted, true)
  assert.equal(app.removals.length, 1)
  assert.equal(app.removals[0].token, 'A')
  assert.deepEqual(app.push, [])

  finishSignOut(Response.json({ ok: true }))
  await Promise.all([leaving, signingIn])
  assert.deepEqual(app.calls.map(call => call.token), ['A', 'A'])
  assert.equal(app.value.me.userId, 'A')
  assert.equal(app.store.get(tokenKey), 'A')
  assert.equal(app.store.get(pushKey), 'device-A')
  assert.deepEqual(app.push, ['A'])
})

test('a confirmed user stays in the signed-in shell until push removal settles', async (t) => {
  let finishSignOut
  const unregistering = new Promise(resolve => { finishSignOut = resolve })
  const app = mount(t, { fetchPlan: () => ok('A'), unregisterDevice: () => unregistering })
  await app.confirmation
  const leaving = app.value.signOut()
  app.emit('background', 'active')
  await flush()
  assert.equal(app.value.token, 'A')
  assert.equal(app.value.me.userId, 'A')
  assert.equal(app.value.orgId, 'A')
  assert.equal(app.calls.length, 1)

  finishSignOut(Response.json({ ok: true }))
  await leaving
  assert.equal(app.value.token, null)
  assert.equal(app.value.me, null)
  assert.equal(app.value.orgId, null)
  assert.equal(app.store.has(tokenKey), false)
  assert.equal(app.store.has(pushKey), false)
})

test('a failed sign-out credential deletion resumes confirmation and honors a current denial', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let finishRecovery, finishRemoval
  const recovery = new Promise(resolve => { finishRecovery = resolve })
  const removal = new Promise(resolve => { finishRemoval = resolve })
  let tokenDeletes = 0
  const app = mount(t, {
    fetchPlan: n => {
      if (n === 1) return new Promise(() => {})
      return n === 2 ? recovery : denied(401)
    },
    unregisterDevice: () => removal,
    beforeStoreDelete: (key) => {
      if (key === tokenKey && ++tokenDeletes === 1) throw new Error('credential deletion failed')
    },
  })
  await flush()
  app.emit('background', 'active')
  t.mock.timers.tick(100)
  await flush()
  const leaving = assert.rejects(app.value.signOut(), /credential deletion failed/)
  app.emit('background', 'active')
  finishRecovery(denied(401))
  await flush()
  assert.deepEqual(app.calls.map(call => call.token), ['A', 'A'])
  assert.equal(app.calls[1].signal?.aborted, true)
  assert.equal(app.value.token, 'A')
  assert.equal(app.value.me, null)
  assert.equal(app.removals[0].token, 'A')

  finishRemoval(denied(401))
  await leaving
  await flush()
  assert.deepEqual(app.calls.map(call => call.token), ['A', 'A', 'A'])
  assert.equal(app.value.token, null)
  assert.equal(app.value.me, null)
  assert.equal(app.store.has(tokenKey), false)
  assert.equal(app.draftClears, 1)
})

test('a failed sign-out workspace deletion still clears drafts and the removed session', async (t) => {
  const app = mount(t, {
    fetchPlan: () => ok('A'),
    beforeStoreDelete: (key) => {
      if (key === orgKey) throw new Error('workspace deletion failed')
    },
  })
  await app.confirmation
  await assert.rejects(app.value.signOut(), /workspace deletion failed/)
  assert.equal(app.store.has(tokenKey), false)
  assert.equal(app.value.token, null)
  assert.equal(app.value.me, null)
  assert.equal(app.value.orgId, null)
  assert.equal(app.draftClears, 1)
})

test('reusing a saved token still fences off the previous confirmation', async (t) => {
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const app = mount(t, { fetchPlan: n => n === 1 ? pending : ok('A') })
  await flush()
  await app.value.signIn('A', 'A')
  finish(denied(401))
  await flush()
  assert.deepEqual(app.calls.map(call => call.token), ['A', 'A'])
  assert.equal(app.value.me.userId, 'A')
  assert.equal(app.store.get(tokenKey), 'A')
  assert.deepEqual(app.push, ['A'])
})

test('a canceled response body cannot return a user or a session denial through Api.me', async (t) => {
  const app = mount(t, { fetchPlan: () => ok('A') })
  await app.confirmation
  for (const status of [200, 401]) {
    let finish
    const body = new Promise(resolve => { finish = resolve })
    t.mock.method(globalThis, 'fetch', async () => ({
      ok: status === 200, status, headers: new Headers(), text: () => body,
    }))
    const controller = new AbortController()
    const response = app.value.api.me(controller.signal)
    await flush()
    controller.abort()
    finish(JSON.stringify(profile('old')))
    await assert.rejects(response, { name: 'AbortError' })
  }
  assert.equal(app.value.token, 'A')
})

test('a pending account switch fences a late network failure until the new profile confirms', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let breakOld, releaseStorage, confirmNew
  const old = new Promise((_, reject) => { breakOld = reject })
  const storage = new Promise(resolve => { releaseStorage = resolve })
  const next = new Promise(resolve => { confirmNew = resolve })
  const app = mount(t, {
    fetchPlan: n => n === 1 ? old : next,
    beforeStoreWrite: (key, entry) => key === tokenKey && entry === 'B' ? storage : undefined,
  })
  await flush()
  const switching = app.value.signIn('B', 'B')
  await flush()
  breakOld(new TypeError('offline'))
  app.emit('background', 'active')
  t.mock.timers.tick(60_000)
  await flush()
  assert.deepEqual(app.calls.map(x => x.token), ['A'])
  assert.equal(app.value.me, null)
  assert.equal(app.value.orgId, null)
  assert.equal(app.store.get(tokenKey), 'A')
  assert.deepEqual(app.push, [])

  releaseStorage()
  await flush()
  assert.deepEqual(app.calls.map(x => x.token), ['A', 'B'])
  assert.equal(app.value.token, 'B')
  assert.equal(app.value.me, null)
  assert.equal(app.value.orgId, null)
  confirmNew(ok('B'))
  await switching
  assert.equal(app.value.me.userId, 'B')
  assert.equal(app.value.orgId, 'B')
  assert.deepEqual(app.push, ['B'])
})

test('a failed pending account switch resumes confirmation of the saved session', async (t) => {
  for (const failedKey of [tokenKey, orgKey]) {
    await t.test(failedKey, async (t) => {
      let breakOld, breakStorage
      const old = new Promise((_, reject) => { breakOld = reject })
      const storage = new Promise((_, reject) => { breakStorage = reject })
      const app = mount(t, {
        fetchPlan: n => n === 1 ? old : ok('A'),
        beforeStoreWrite: (key, entry) => key === failedKey && entry === 'B' ? storage : undefined,
      })
      await flush()
      const switching = assert.rejects(app.value.signIn('B', 'B'), /storage unavailable/)
      await flush()
      breakOld(new TypeError('offline'))
      await flush()
      breakStorage(new Error('storage unavailable'))
      await switching
      await flush()
      app.emit('background', 'active')
      await flush()
      assert.deepEqual(app.calls.map(x => x.token), ['A', 'A'])
      assert.equal(app.value.me.userId, 'A')
      assert.equal(app.value.orgId, 'A')
      assert.equal(app.store.get(tokenKey), 'A')
      assert.equal(app.store.get(orgKey), 'A')
    })
  }
})

test('simulated stalled restore with production timers', { skip: !process.env.HONMARU_SESSION_BENCH_BASE }, async (t) => {
  for (const revision of [process.env.HONMARU_SESSION_BENCH_BASE, undefined]) {
    await t.test(revision ?? 'current source', async (t) => {
      const app = mount(t, {
        revision, readDelay: 5,
        fetchPlan: n => n === 1 ? new Promise(() => {}) : wait(120).then(() => ok('A')),
      })
      await wait(75)
      app.emit('background')
      await wait(100)
      const resumed = performance.now()
      app.emit('active')
      assert.equal((await app.confirmation).userId, 'A')
      t.diagnostic(`foreground to profile: ${Math.round(performance.now() - resumed)} ms; /me requests: ${app.calls.length}`)
    })
  }
})

test('expired credential deletion failure still clears drafts and invalidates the saved token', async t => {
  const app = mount(t, {
    fetchPlan: n => n === 1 ? denied(401) : ok('B'),
    beforeStoreDelete: key => { if (key === tokenKey) throw Error('locked') },
  })
  await flush()
  assert.equal(app.draftClears, 1)
  assert.equal(app.value.token, null)
  assert.ok(!app.store.get(tokenKey))
  await app.value.signIn('B')
  assert.equal(app.value.me.userId, 'B')
})

test('Channels can retry a stalled restore without exposing the saved workspace', async t => {
  const app = mount(t, { fetchPlan: n => n === 1 ? new Promise(() => {}) : ok('B') })
  await flush()
  assert.equal(app.value.orgId, null)
  app.value.retryConfirmation()
  await flush()
  assert.equal(app.calls[0].signal.aborted, true)
  assert.equal(app.value.orgId, 'B')
  app.value.retryConfirmation()
  await flush()
  assert.equal(app.calls.length, 2)
})

test('a stuck removal permits local logout and keeps the notification warning', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = mount(t, { fetchPlan: () => ok('A'), unregisterDevice: () => new Promise(() => {}) })
  await app.confirmation
  const leaving = app.value.signOut()
  await flush()
  t.mock.timers.tick(5000)
  await leaving
  assert.equal(app.value.token, null)
  assert.equal(app.value.pushPending, true)
  assert.equal(app.store.get(pushKey), 'device-A')
})

test('logout waits for a dispatched registration before removing the device', async t => {
  const posted = Promise.withResolvers()
  let owner = null
  const app = mount(t, {
    fetchPlan: () => ok('A'),
    post: async token => { await posted.promise; owner = token; return Response.json({ ok: true }) },
    unregisterDevice: async () => { owner = null; return Response.json({ ok: true }) },
  })
  app.store.delete(pushKey)
  await app.confirmation
  await flush()
  const leaving = app.value.signOut()
  await flush()
  posted.resolve()
  await leaving
  await flush()
  assert.equal(owner, null)
  assert.equal(app.value.token, null)
})

test('a slow device lookup still removes the old registration before logout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = mount(t, {
    fetchPlan: () => ok('A'),
    beforeStoreRead: key => key === pushKey ? new Promise(resolve => setTimeout(resolve, 5001)) : undefined,
  })
  await app.confirmation
  const leaving = app.value.signOut()
  await flush()
  t.mock.timers.tick(5000)
  await flush()
  assert.equal(app.value.token, 'A')
  t.mock.timers.tick(1)
  await leaving
  assert.equal(app.removals[0].token, 'A')
  assert.equal(app.value.token, null)
})

test('a late deletion cannot schedule a repair after another logout and login', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const delayed = Promise.withResolvers()
  const posts = []
  let owner
  const app = mount(t, {
    fetchPlan: (_, init) => ok(init.headers['x-session-token'][0]),
    post: async token => { posts.push(token); owner = token; return Response.json({ ok: true }) },
    unregisterDevice: async () => { await delayed.promise; owner = null; return Response.json({ ok: true }) },
  })
  await app.confirmation
  await flush()
  const leaving = app.value.signOut()
  await flush()
  t.mock.timers.tick(5000)
  await leaving
  delayed.resolve()
  await flush()
  await app.value.signIn('A2')
  await flush()
  await app.value.signOut()
  await app.value.signIn('B')
  await flush()
  assert.deepEqual(posts, ['A', 'A2', 'B'])
  assert.equal(owner, 'B')
})

test('a hung push lookup permits local sign-out without resuming confirmation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = mount(t, {
    fetchPlan: n => n === 1 ? new Promise(() => {}) : ok('A'),
    beforeStoreRead: key => key === pushKey ? new Promise(() => {}) : undefined,
  })
  await flush()
  const leaving = app.value.signOut()
  await flush()
  t.mock.timers.tick(10000)
  await leaving
  await flush()
  assert.equal(app.value.me, null)
  assert.equal(app.value.token, null)
  assert.equal(app.removals.length, 0)
})

test('a superseded credential cannot become the restart account when the next save fails', async t => {
  for (const failure of [tokenKey, orgKey, null]) {
    await t.test(failure ?? 'newest succeeds', async t => {
      const begun = Promise.withResolvers()
      const release = Promise.withResolvers()
      const app = mount(t, {
        fetchPlan: (_, init) => ok(init.headers['x-session-token']),
        beforeStoreWrite: async (key, entry) => {
          if (key === tokenKey && entry === 'B') {
            begun.resolve()
            await release.promise
          }
          if (key === failure && entry === 'C') throw Error('storage unavailable')
        },
      })
      await app.confirmation
      const first = app.value.signIn('B', 'B')
      await begun.promise
      const last = app.value.signIn('C', 'C')
      release.resolve()
      await Promise.all([first, failure ? assert.rejects(last, /storage unavailable/) : last])
      await flush()
      const expected = failure ? 'A' : 'C'
      assert.equal(app.value.token, expected)
      assert.equal(app.value.me.userId, expected)
      assert.equal(app.value.orgId, expected)
      assert.equal(app.store.get(tokenKey), expected)
      assert.equal(app.store.get(orgKey), expected)
      assert.deepEqual(app.push, failure ? ['A'] : ['A', 'C'])
      assert.equal(app.calls.some(call => call.token === 'B'), false)
    })
  }
})

test('failed credential rollback clears the superseded account before the next failure', async t => {
  const begun = Promise.withResolvers()
  const release = Promise.withResolvers()
  const app = mount(t, {
    fetchPlan: () => ok('A'),
    beforeStoreWrite: async (key, entry) => {
      if (key !== tokenKey) return
      if (entry !== 'B') throw Error('storage unavailable')
      begun.resolve()
      await release.promise
    },
  })
  await app.confirmation
  const first = app.value.signIn('B')
  await begun.promise
  const last = assert.rejects(app.value.signIn('C'), /storage unavailable/)
  release.resolve()
  await Promise.all([first, last])
  assert.equal(app.value.token, null)
  assert.equal(app.value.me, null)
  assert.equal(app.store.has(tokenKey), false)
})

test('a corrupt device entry still allows removal using the native device token', async t => {
  const app = mount(t, {
    fetchPlan: () => ok('A'),
    post: async () => Response.json({ ok: true }),
    beforeStoreRead: key => { if (key === pushKey) throw Error('corrupt entry') },
  })
  await app.confirmation
  await flush()
  await app.value.signOut()
  assert.equal(app.removals.length, 1)
  assert.equal(app.value.token, null)
  assert.equal(app.draftClears, 1)
  assert.equal(app.value.pushPending, true)
  assert.equal(app.store.get(pushKey), 'phone')
})

for (const restoring of [true, false]) {
  test('offline logout clears the local credential and shows a persistent notification warning during restore=' + restoring, async t => {
    const app = mount(t, {
      fetchPlan: n => restoring && n === 1 ? new Promise(() => {}) : ok('A'),
      unregisterDevice: async () => denied(503),
    })
    await flush()
    await app.value.signOut()
    await flush()
    assert.equal(app.value.token, null)
    assert.equal(app.value.me, null)
    assert.equal(app.store.has(tokenKey), false)
    assert.equal(app.draftClears, 1)
    assert.equal(app.calls.length, 1)
    assert.equal(app.value.pushPending, true)
    assert.equal(app.store.get('honmaru.pushPending'), '1')
  })
}

test('silently ignored token deletion cannot report a successful local logout', async t => {
  const app = mount(t, {
    fetchPlan: () => ok('A'),
    beforeStoreDelete: key => key === tokenKey ? 'drop' : undefined,
  })
  await app.confirmation
  await assert.rejects(app.value.signOut(), /sign out/i)
  assert.equal(app.value.token, 'A')
  assert.equal(app.value.logoutFailed, true)
})

test('native cleanup finishes before a new account registers and clears the warning', async t => {
  const reset = Promise.withResolvers()
  const events = []
  const app = mount(t, {
    fetchPlan: (_, init) => ok(init.headers['x-session-token']),
    post: async token => { events.push('register ' + token); return Response.json({ ok: true }) },
    unregisterDevice: async token => { events.push('remove ' + token); return denied(503) },
    nativeReset: async () => { events.push('reset'); await reset.promise },
  })
  await app.confirmation
  await flush()
  await app.value.signOut()
  await app.value.signIn('B')
  await flush()
  assert.equal(app.value.me.userId, 'B')
  assert.equal(app.value.pushPending, true)
  assert.deepEqual(events, ['register A', 'remove A', 'reset'])
  reset.resolve()
  await flush()
  assert.deepEqual(events, ['register A', 'remove A', 'reset', 'register B'])
  assert.equal(app.value.pushPending, false)
  assert.equal(app.store.has('honmaru.pushPending'), false)
})

function pushFixture({ lookup, post, target, storage = new Map() } = {}) {
  let rotate, handler
  const active = new Set()
  const attempts = []
  const api = {
    registerDevice: async ({ deviceToken }) => {
      attempts.push(deviceToken)
      await post?.(deviceToken)
      active.add(deviceToken)
    },
    unregisterDevice: async token => { active.delete(token) },
  }
  const push = compile('apps/mobile/src/lib/push.ts', {
    '@honmaru/core': {},
    'expo-device': { isDevice: true },
    'expo-notifications': {
      setNotificationHandler(value) { handler = value },
      addPushTokenListener(fn) { rotate = data => fn({ data }); return { remove() {} } },
      getPermissionsAsync: async () => ({ status: 'granted' }),
      getDevicePushTokenAsync: lookup ?? (async () => ({ data: 'first' })),
    },
    'expo-secure-store': {
      getItemAsync: async key => storage.get(key) ?? null,
      setItemAsync: async (key, value) => storage.set(key, value),
      deleteItemAsync: async key => storage.delete(key),
    },
    'react-native': { Platform: { OS: 'ios' } },
    'expo-application': { getIosPushNotificationServiceEnvironmentAsync: target ?? (async () => 'production') },
  })
  push.watchPushToken(api)
  return { active, attempts, rotate, handler, start: () => push.registerForPush(api), exit: () => push.unregisterPush(api) }
}

test('failed rotation keeps both possible registrations removable after restart', async () => {
  const storage = new Map([[pushKey, 'old']])
  const app = pushFixture({ storage, post: async () => { throw Error('offline') } })
  await app.start()
  const restarted = pushFixture({ storage })
  restarted.active.add('old')
  restarted.active.add('first')
  await restarted.exit()
  assert.deepEqual([...restarted.active], [])
})

test('replacement events recover a failed initial registration', async () => {
  const app = pushFixture({ post: async token => { if (token === 'first') throw Error('offline') } })
  await app.start()
  app.rotate('replacement')
  await flush()
  assert.deepEqual([...app.active], ['replacement'])
  assert.equal((await app.handler.handleNotification()).shouldShowBanner, true)
})

test('a late native lookup cannot replace a newer event', async () => {
  const lookup = Promise.withResolvers()
  const app = pushFixture({ lookup: () => lookup.promise })
  const registering = app.start()
  await flush()
  app.rotate('latest')
  lookup.resolve({ data: 'first' })
  await registering
  await flush()
  assert.deepEqual([...app.active], ['latest'])
})

test('out-of-order iOS metadata completion keeps the newest token', async () => {
  let calls = 0
  const held = Promise.withResolvers()
  const app = pushFixture({ target: async () => ++calls === 2 ? held.promise : 'production' })
  await app.start()
  app.rotate('second')
  app.rotate('third')
  await flush()
  held.resolve('production')
  await flush()
  assert.deepEqual([...app.active], ['third'])
  await app.exit()
  assert.equal(app.active.size, 0)
})

test('foreground retries failed registration and clears the warning only after success', async t => {
  let attempts = 0
  const app = mount(t, {
    fetchPlan: () => ok('A'),
    post: async () => ++attempts === 1 ? denied(503) : Response.json({ ok: true }),
  })
  await app.confirmation
  await flush()
  assert.equal(app.value.pushPending, true)
  app.emit('background', 'active')
  await flush()
  assert.equal(attempts, 2)
  assert.equal(app.value.pushPending, false)
  assert.equal(app.calls.length, 1)
})

test('a late token lookup after logout cannot register on a new session', async () => {
  const held = Promise.withResolvers()
  const app = pushFixture({ target: () => held.promise })
  const first = app.start()
  await flush()
  await app.exit()
  held.resolve('production')
  await first
  assert.deepEqual(app.attempts, [])
})

test('foreground lets a nearly complete confirmation finish even when retry would fail', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const result = Promise.withResolvers()
  const app = mount(t, { fetchPlan: n => n === 1 ? result.promise : denied(503) })
  await flush()
  app.emit('background', 'active')
  t.mock.timers.tick(40)
  result.resolve(ok('A'))
  await flush()
  t.mock.timers.tick(100)
  await flush()
  assert.equal(app.value.me?.userId, 'A')
  assert.equal(app.calls.length, 1)
})

test('a stalled POST cannot block the next account or retake its token on late completion', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const old = Promise.withResolvers()
  let owner
  const app = mount(t, {
    fetchPlan: (_, init) => ok(init.headers['x-session-token']),
    post: async token => {
      if (token === 'A') await old.promise
      owner = token
      return Response.json({ ok: true })
    },
  })
  await app.confirmation
  await flush()
  const leaving = app.value.signOut()
  await flush()
  t.mock.timers.tick(5000)
  await leaving
  await app.value.signIn('B')
  await flush()
  assert.equal(owner, 'B')
  assert.equal(app.value.pushPending, true)
  old.resolve()
  await flush()
  assert.equal(owner, 'B')
  assert.equal(app.value.pushPending, false)
})

test('a slow warning clear cannot erase a later registration failure', async t => {
  const gate = Promise.withResolvers()
  let posts = 0
  const app = mount(t, {
    fetchPlan: () => ok('A'),
    post: async () => ++posts === 1 ? Response.json({ ok: true }) : denied(503),
    beforeStoreDelete: key => key === 'honmaru.pushPending' ? gate.promise : undefined,
  })
  await app.confirmation
  await flush()
  app.rotate('new')
  await flush()
  assert.equal(app.value.pushPending, true)
  gate.resolve()
  await flush()
  assert.equal(app.value.pushPending, true)
  assert.equal(app.store.get('honmaru.pushPending'), '1')
})

test('a different token cannot clear offline logout cleanup, even through another logout', async t => {
  let device = 'phone'
  const app = mount(t, {
    fetchPlan: (_, init) => ok(init.headers['x-session-token']),
    post: async () => Response.json({ ok: true }),
    device: () => device,
    unregisterDevice: async token => token === 'A' ? denied(503) : Response.json({ ok: true }),
  })
  await app.confirmation
  await flush()
  await app.value.signOut()
  device = 'replacement'
  await app.value.signIn('B')
  await flush()
  assert.equal(app.value.pushPending, true)
  await app.value.signOut()
  assert.equal(app.store.get('honmaru.pushPending'), '1')
  device = 'phone'
  await app.value.signIn('C')
  await flush()
  assert.equal(app.value.pushPending, false)
})
