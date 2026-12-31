const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { resolve } = require('node:path')
const { setImmediate: flush } = require('node:timers/promises')
const { test } = require('node:test')
const root = resolve(__dirname, '../../..')
const ts = createRequire(resolve(root, 'packages/core/package.json'))('typescript')
function compile(path, dependencies) {
  const source = readFileSync(resolve(root, path), 'utf8')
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
const profile = (userId) => ({ userId, orgId: userId, orgs: [{ id: userId }] })
const ok = (userId) => Response.json(profile(userId))
const denied = (status) => Response.json({}, { status })

function mount(t, fetchPlan, { read, save, logout, remove, clear, saved = 'A' } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const store = new Map([[tokenKey, saved], [orgKey, 'A']])
  const calls = []
  const push = []
  const state = []
  const effects = []
  let listener, value
  let hook = 0
  const core = compile('packages/core/src/api.ts', {
    '../../protocol/src/v2': compile('packages/protocol/src/v2.ts', {}),
  })
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://synthetic.invalid/me')
    calls.push(init.headers['x-session-token'])
    return fetchPlan(calls.length)
  })
  const secureStore = {
    getItemAsync: async key => { await read?.(key); return store.get(key) ?? null },
    setItemAsync: async (key, entry) => {
      await save?.(key, entry)
      store.set(key, entry)
    },
    deleteItemAsync: async key => { await remove?.(key); store.delete(key) },
  }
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
    'react/jsx-runtime': { jsx: (_, props) => { value = props.value } },
    'react-native': {
      AppState: {
        currentState: 'active',
        addEventListener: (_, handle) => { listener = handle; return { remove: () => { listener = null } } },
      },
    },
    'expo-constants': { default: { expoConfig: { extra: { apiBase: 'https://synthetic.invalid' } } } },
    'expo-secure-store': secureStore,
    './push': {
      registerForPush: async () => { push.push(value.me.userId) },
      unregisterPush: async () => logout?.(),
      watchPushToken: () => {},
    },
    './drafts': { clearDrafts: async () => clear?.() },
  })
  function render() {
    hook = 0
    SessionProvider({ children: null })
  }
  render()
  const cleanups = effects.map(effect => effect())
  t.after(() => cleanups.forEach(cleanup => cleanup?.()))
  return {
    calls, store, push,
    get value() { return value },
    emit: (...states) => states.forEach(next => listener?.(next)),
    async advance(ms) { t.mock.timers.tick(ms); await flush() },
  }
}

for (const delay of [40, 99, 101, 150, 5000]) {
  test('original profile survives a failed resume request at ' + delay + ' ms', async t => {
    const first = Promise.withResolvers()
    const app = mount(t, n => n === 1 ? first.promise : denied(503))
    await flush()
    app.emit('background', 'active')
    await app.advance(delay)
    first.resolve(ok('A'))
    await app.advance(0)
    await app.advance(18000)
    assert.equal(app.value.me.userId, 'A')
    assert.equal(app.calls.length, delay < 100 ? 1 : 2)
    assert.deepEqual(app.push, ['A'])
  })
}

for (const winner of [1, 2]) {
  test('only one extra request, even with repeated resumes, winner ' + winner, async t => {
    const pending = [Promise.withResolvers(), Promise.withResolvers()]
    const app = mount(t, n => pending[n - 1].promise)
    await flush()
    app.emit('inactive', 'active')
    await app.advance(200)
    assert.equal(app.calls.length, 1)
    for (let i = 0; i < 5; i++) {
      app.emit('background', 'inactive', 'active', 'active')
      await app.advance(150)
    }
    assert.deepEqual(app.calls, ['A', 'A'])
    pending[winner - 1].resolve(ok('A'))
    await flush()
    pending[2 - winner].resolve(denied(503))
    await flush()
    assert.equal(app.value.me.userId, 'A')
    assert.deepEqual(app.push, ['A'])
    assert.equal(app.store.get(tokenKey), 'A')
  })

  for (const status of [401, 409]) {
    test('request ' + winner + ' denies with ' + status + ' before late success', async t => {
      const pending = [Promise.withResolvers(), Promise.withResolvers()]
      const app = mount(t, n => pending[n - 1].promise)
      await flush()
      app.emit('background', 'active')
      await app.advance(100)
      pending[winner - 1].resolve(denied(status))
      await flush()
      pending[2 - winner].resolve(ok('A'))
      await app.advance(18000)
      assert.equal(app.value.token, null)
      assert.equal(app.store.has(tokenKey), false)
      assert.deepEqual(app.push, [])
    })
  }
}

test('logout fences both responses before device cleanup finishes', async t => {
  const cleanup = Promise.withResolvers()
  const pending = [Promise.withResolvers(), Promise.withResolvers()]
  const app = mount(t, n => pending[n - 1].promise, { logout: () => cleanup.promise })
  await flush()
  app.emit('background', 'active')
  await app.advance(100)
  const leaving = app.value.signOut()
  pending[0].resolve(ok('A'))
  pending[1].resolve(denied(401))
  app.emit('background', 'active')
  await app.advance(18000)
  assert.equal(app.value.token, 'A')
  assert.deepEqual(app.push, [])
  cleanup.resolve()
  await leaving
  assert.equal(app.value.token, null)
})

for (const next of ['A', 'B']) {
  test('replacing the session with ' + next + ' fences old results during storage', async t => {
    const save = Promise.withResolvers()
    const pending = [Promise.withResolvers(), Promise.withResolvers()]
    const app = mount(t, n => n < 3 ? pending[n - 1].promise : ok(next), { save: () => save.promise })
    await flush()
    app.emit('background', 'active')
    await app.advance(100)
    const switching = app.value.signIn(next)
    pending[0].resolve(denied(401))
    await flush()
    assert.equal(app.value.token, 'A')
    save.resolve()
    await switching
    pending[1].resolve(ok('stale'))
    await flush()
    assert.equal(app.value.me.userId, next)
    assert.deepEqual(app.push, [next])
    assert.deepEqual(app.calls, ['A', 'A', next])
  })
}

test('two stalled requests share the original deadline and one retry', async t => {
  const app = mount(t, n => n < 3 ? new Promise(() => {}) : ok('A'))
  await flush()
  app.emit('background', 'active')
  await app.advance(100)
  await app.advance(14900)
  await app.advance(2999)
  assert.equal(app.calls.length, 2)
  await app.advance(1)
  assert.deepEqual(app.push, ['A'])
})

test('a failed account switch resumes confirmation for the saved session', async t => {
  const app = mount(t, n => n === 1 ? new Promise(() => {}) : ok('A'), {
    save: async () => { throw Error('locked') },
  })
  await flush()
  app.emit('background', 'active')
  await assert.rejects(app.value.signIn('B'), /locked/)
  await app.advance(100)
  assert.deepEqual(app.calls, ['A', 'A'])
  assert.deepEqual(app.push, ['A'])
})

test('a transport failure during the grace period keeps the scheduled recovery', async t => {
  const first = Promise.withResolvers()
  const app = mount(t, n => n === 1 ? first.promise : ok('A'))
  await flush()
  app.emit('background', 'active')
  first.resolve(denied(503))
  await flush()
  await app.advance(100)
  assert.deepEqual(app.push, ['A'])
  await app.advance(18000)
  assert.equal(app.calls.length, 2)
})

test('active after inactive immediately retries a pending backoff', async t => {
  const app = mount(t, n => n < 5 ? denied(503) : ok('A'))
  await flush()
  for (const delay of [3000, 10000, 30000]) await app.advance(delay)
  app.emit('inactive', 'active')
  await flush()
  assert.equal(app.value.me?.userId, 'A')
  await app.advance(60000)
  assert.equal(app.calls.length, 5)
})

for (const retry of ['timer', 'resume', 'backup']) {
  test('failed original keeps normal recovery while backup runs via ' + retry, async t => {
    const first = Promise.withResolvers()
    const backup = Promise.withResolvers()
    const app = mount(t, n => n === 1 ? first.promise : n === 2 ? backup.promise : ok('A'))
    await flush()
    app.emit('background', 'active')
    await app.advance(200)
    first.resolve(denied(503))
    await flush()
    assert.equal(app.value.orgId, 'A')
    if (retry === 'backup') backup.resolve(ok('A'))
    if (retry === 'resume') app.emit('background', 'active')
    await app.advance(retry === 'timer' ? 3000 : 0)
    assert.equal(app.value.me?.userId, 'A')
    backup.resolve(denied(401))
    await app.advance(18000)
    assert.equal(app.calls.length, retry === 'backup' ? 2 : 3)
    assert.deepEqual(app.push, ['A'])
  })
}

for (const status of [200, 401, 503]) {
  test('a replacement response after logout cannot publish or retry ' + status, async t => {
    const cleanup = Promise.withResolvers()
    const replacement = Promise.withResolvers()
    const app = mount(t, n => n === 1 ? ok('A') : replacement.promise, { logout: () => cleanup.promise })
    await flush()
    const leaving = app.value.signOut()
    const switching = app.value.signIn('B')
    await flush()
    cleanup.resolve()
    await leaving
    replacement.resolve(status === 200 ? ok('B') : denied(status))
    await switching
    await app.advance(18000)
    assert.equal(app.value.token, null)
    assert.equal(app.value.me, null)
    assert.equal(app.value.orgId, null)
    assert.deepEqual(app.calls, ['A', 'B'])
    assert.deepEqual(app.push, ['A'])
  })
}

test('failed credential removal restarts the cancelled profile check', async t => {
  const app = mount(t, n => n === 1 ? new Promise(() => {}) : ok('A'), {
    remove: key => { if (key === tokenKey) throw Error('locked') },
  })
  await flush()
  await assert.rejects(app.value.signOut(), /locked/)
  await flush()
  assert.deepEqual(app.calls, ['A', 'A'])
  assert.deepEqual(app.push, ['A'])
})

test('a denied profile cannot erase a replacement requested during draft cleanup', async t => {
  const cleanup = Promise.withResolvers()
  const app = mount(t, n => n === 1 ? denied(401) : ok('B'), { clear: () => cleanup.promise })
  await flush()
  const switching = app.value.signIn('B')
  await flush()
  assert.equal(app.value.me, null)
  assert.equal(app.value.ready, false)
  assert.deepEqual(app.calls, ['A'])
  cleanup.resolve()
  await switching
  assert.equal(app.store.get(tokenKey), 'B')
  assert.equal(app.value.me.userId, 'B')
})

for (const body of ['{"userId":"A","orgId":"A","locale":42}', '{"userId":"A","orgId":"A","orgs":[{"id":"A","name":{}}]}', '', '{"userId":', '{}', '{"userId":"A","orgs":[null]}', '{"userId":"A","orgId":42}']) {
  test('invalid profile retries without publishing ' + JSON.stringify(body), async t => {
    const app = mount(t, n => n === 1 ? new Response(body) : ok('A'))
    await flush()
    assert.equal(app.value.me, null)
    assert.deepEqual(app.push, [])
    await app.advance(3000)
    assert.equal(app.value.me?.userId, 'A')
    assert.deepEqual(app.push, ['A'])
  })
}

for (const status of [200, 401, 409]) {
  test('an empty backup cannot beat the original ' + status, async t => {
    const first = Promise.withResolvers()
    const app = mount(t, n => n === 1 ? first.promise : new Response(''))
    await flush()
    app.emit('background', 'active')
    await app.advance(101)
    first.resolve(status === 200 ? ok('A') : denied(status))
    await flush()
    await app.advance(18000)
    assert.equal(app.value.token, status === 200 ? 'A' : null)
    assert.deepEqual(app.push, status === 200 ? ['A'] : [])
    assert.equal(app.calls.length, 2)
  })
}

test('workspace deletion failure cannot keep a removed credential signed in', async t => {
  const original = Promise.withResolvers()
  let cleared = false
  const app = mount(t, () => original.promise, {
    remove: key => { if (key === orgKey) throw Error('locked') },
    clear: () => { cleared = true },
  })
  await flush()
  await assert.rejects(app.value.signOut(), /locked/)
  original.resolve(ok('A'))
  await flush()
  assert.equal(app.value.token, null)
  assert.equal(app.store.has(tokenKey), false)
  assert.equal(cleared, true)
  assert.deepEqual(app.push, [])
})

test('failed replacement cannot preserve a denied credential during draft cleanup', async t => {
  const cleanup = Promise.withResolvers()
  const app = mount(t, () => denied(401), {
    save: () => { throw Error('locked') },
    clear: () => cleanup.promise,
  })
  await flush()
  const switching = assert.rejects(app.value.signIn('B'), /locked/)
  cleanup.resolve()
  await switching
  await flush()
  assert.equal(app.store.has(tokenKey), false)
})

for (const locked of [false, true]) {
  test('same-account return waits for draft cleanup, workspace locked=' + locked, async t => {
    const cleanup = Promise.withResolvers()
    const app = mount(t, () => ok('A'), {
      clear: () => cleanup.promise,
      remove: key => { if (locked && key === orgKey) throw Error('locked') },
    })
    await flush()
    const leaving = app.value.signOut()
    await flush()
    assert.equal(app.value.ready && !app.value.token, false)
    const returning = app.value.signIn('A')
    await flush()
    assert.deepEqual(app.calls, ['A'])
    assert.deepEqual(app.push, ['A'])
    cleanup.resolve()
    if (locked) await assert.rejects(leaving, /locked/)
    else await leaving
    await returning
    assert.equal(app.value.ready, true)
    assert.equal(app.value.me.userId, 'A')
    assert.deepEqual(app.calls, ['A', 'A'])
  })
}

test('failed replacement during workspace lookup resumes the saved profile', async t => {
  const lookup = Promise.withResolvers()
  const app = mount(t, () => ok('A'), {
    read: key => key === orgKey ? lookup.promise : undefined,
    save: () => { throw Error('locked') },
  })
  await flush()
  await assert.rejects(app.value.signIn('B'), /locked/)
  lookup.resolve()
  await flush()
  assert.deepEqual(app.calls, ['A'])
  assert.equal(app.value.me.userId, 'A')
})

for (const deniedLogin of [false, true]) {
  test('a corrected draft index permits a later sign-in, denial=' + deniedLogin, async t => {
    let clears = 0
    const app = mount(t, (n) => deniedLogin && n === 2 ? denied(401) : ok(n === 1 ? 'A' : 'B'), {
      clear: () => { if (++clears === 1) throw Error('invalid index') },
    })
    await flush()
    await assert.rejects(deniedLogin ? app.value.signIn('expired') : app.value.signOut(), /invalid index/)
    assert.equal(app.value.ready, true)
    assert.equal(app.value.token, deniedLogin ? null : 'A')
    assert.equal(app.store.get(tokenKey), deniedLogin ? '' : undefined)
    await app.value.signIn('B')
    assert.equal(app.value.me.userId, 'B')
    assert.equal(app.store.get(tokenKey), 'B')
    await app.value.signOut()
    assert.equal(clears, 3)
    assert.equal(app.store.has(tokenKey), false)
  })
}

for (const failedKey of [orgKey, tokenKey]) {
  test('a failed invitation save keeps the previous restart account and workspace, failure=' + failedKey, async t => {
    const app = mount(t, () => ok('A'), {
      save: key => { if (key === failedKey) throw Error('locked') },
    })
    await flush()
    await assert.rejects(app.value.signIn('B', 'new-org'), /locked/)
    assert.equal(app.value.token, 'A')
    assert.equal(app.store.get(tokenKey), 'A')
    assert.equal(app.store.get(orgKey), 'A')
  })
}

for (const status of [401, 409]) {
  for (const next of [null, 'A', 'B']) {
    test('late ' + status + ' after backup success, replacement ' + next, async t => {
      const first = Promise.withResolvers()
      const app = mount(t, n => n === 1 ? first.promise : ok(n === 2 ? 'A' : next))
      await flush()
      app.emit('background', 'active')
      await app.advance(100)
      assert.equal(app.value.me.userId, 'A')
      if (next) await app.value.signIn(next)
      first.resolve(denied(status))
      await flush()
      assert.equal(app.value.token, next)
      assert.equal(app.value.me?.userId ?? null, next)
      assert.equal(app.store.get(tokenKey) ?? null, next)
    })
  }
}

test('invalid backup locale cannot replace a healthy original profile', async t => {
  const first = Promise.withResolvers()
  const app = mount(t, n => n === 1 ? first.promise : Response.json({ ...profile('A'), locale: 42 }))
  await flush()
  app.emit('background', 'active')
  await app.advance(100)
  assert.equal(app.value.me, null)
  first.resolve(Response.json({ ...profile('A'), locale: 'ja' }))
  await flush()
  assert.equal(app.value.me.locale, 'ja')
  assert.deepEqual(app.push, ['A'])
})

test('stalled cleanup shows sign-in without opening a draft or saving a restart credential', async t => {
  const cleanup = Promise.withResolvers()
  const app = mount(t, n => n === 1 ? denied(401) : ok('B'), { clear: () => cleanup.promise })
  await flush()
  await app.advance(250)
  assert.equal(app.value.ready, true)
  assert.equal(app.value.token, null)
  const switching = app.value.signIn('B')
  await app.advance(61000)
  assert.equal(app.store.get(tokenKey), '')
  assert.deepEqual(app.calls, ['A'])
  cleanup.resolve()
  await switching
  assert.equal(app.value.me.userId, 'B')
})

test('restart during denial resumes draft cleanup without using the rejected token', async t => {
  const cleanup = Promise.withResolvers()
  let started = false
  const app = mount(t, () => ok('B'), {
    saved: '',
    clear: () => { started = true; return cleanup.promise },
  })
  await flush()
  assert.equal(started, true)
  assert.deepEqual(app.calls, [])
  const switching = app.value.signIn('B')
  await flush()
  assert.equal(app.store.get(tokenKey), '')
  cleanup.resolve()
  await switching
  assert.deepEqual(app.calls, ['B'])
  assert.equal(app.store.get(tokenKey), 'B')
})

test('delayed credential deletion finishes before saving a replacement', async t => {
  const deletion = Promise.withResolvers()
  const app = mount(t, n => n === 1 ? denied(409) : ok('B'), {
    remove: key => key === tokenKey ? deletion.promise : undefined,
  })
  await flush()
  await app.advance(250)
  const switching = app.value.signIn('B')
  await flush()
  assert.deepEqual(app.calls, ['A'])
  deletion.resolve()
  await switching
  assert.equal(app.store.get(tokenKey), 'B')
  assert.equal(app.value.me.userId, 'B')
})

test('failed manual draft removal blocks a queued login until logout succeeds', async t => {
  const removal = Promise.withResolvers()
  let damaged = true
  const app = mount(t, n => ok(n === 1 ? 'A' : 'B'), {
    clear: async () => {
      await removal.promise
      if (damaged) throw Error('invalid index')
    },
  })
  await flush()
  const leaving = assert.rejects(app.value.signOut(), /invalid index/)
  await flush()
  const switching = assert.rejects(app.value.signIn('B'), /invalid index/)
  removal.resolve()
  await Promise.all([leaving, switching])
  assert.equal(app.value.token, 'A')
  assert.equal(app.value.me.userId, 'A')
  assert.equal(app.value.ready, true)
  assert.equal(app.store.has(tokenKey), false)
  await assert.rejects(app.value.signIn('B'), /invalid index/)
  assert.deepEqual(app.calls, ['A'])
  damaged = false
  await app.value.signOut()
  assert.equal(app.value.token, null)
  await app.value.signIn('B')
  assert.deepEqual(app.calls, ['A', 'B'])
})

for (const status of [401, 409]) {
  test('denial ' + status + ' keeps the marker through repeated failures until repair', async t => {
    let damaged = true
    const app = mount(t, n => n === 1 ? denied(status) : ok('B'), {
      clear: () => { if (damaged) throw Error('invalid index') },
    })
    await flush()
    assert.equal(app.store.get(tokenKey), '')
    for (let i = 0; i < 2; i++) {
      await assert.rejects(app.value.signIn('B'), /invalid index/)
      assert.equal(app.store.get(tokenKey), '')
      assert.equal(app.value.token, null)
      assert.deepEqual(app.calls, ['A'])
    }
    damaged = false
    await app.value.signIn('B')
    assert.equal(app.value.me.userId, 'B')
    assert.equal(app.store.get(tokenKey), 'B')
  })
}

test('a failed restart cleanup cannot let a queued login overwrite the marker', async t => {
  const cleanup = Promise.withResolvers()
  const app = mount(t, () => ok('B'), { saved: '', clear: () => cleanup.promise })
  await flush()
  const queued = assert.rejects(app.value.signIn('B'), /damaged/)
  cleanup.reject(Error('damaged'))
  await queued
  assert.equal(app.store.get(tokenKey), '')
  assert.equal(app.value.ready, true)
  assert.deepEqual(app.calls, [])
})

test('sign-out cancels a queued replacement without removing the marker early', async t => {
  const cleanup = Promise.withResolvers()
  const app = mount(t, () => ok('B'), { saved: '', clear: () => cleanup.promise })
  await flush()
  const queued = app.value.signIn('B')
  const leaving = app.value.signOut()
  await flush()
  assert.equal(app.store.get(tokenKey), '')
  cleanup.resolve()
  await Promise.all([queued, leaving])
  assert.equal(app.store.has(tokenKey), false)
  assert.deepEqual(app.calls, [])
})

for (const status of [401, 409]) {
  for (const timing of ['during', 'after', 'successful', 'replacement']) {
    test('original ' + status + ' after backup success, logout ' + timing, async t => {
      const original = Promise.withResolvers()
      const removal = Promise.withResolvers()
      let deletes = 0
      let clears = 0
      const app = mount(t, n => n === 1 ? original.promise : ok(n === 2 ? 'A' : 'B'), {
        remove: key => { if (key === tokenKey && ++deletes === 1) return removal.promise },
        clear: () => { clears++ },
      })
      await flush()
      app.emit('background', 'active')
      await app.advance(100)
      assert.equal(app.value.me.userId, 'A')
      const success = timing === 'successful'
      const leaving = success ? app.value.signOut() : assert.rejects(app.value.signOut(), /locked/)
      await flush()
      if (timing === 'during' || success) {
        original.resolve(denied(status))
        await flush()
        assert.equal(clears, 0)
      }
      if (success) removal.resolve()
      else removal.reject(Error('locked'))
      await leaving
      if (timing === 'replacement') await app.value.signIn('B')
      if (timing === 'after' || timing === 'replacement') original.resolve(denied(status))
      await flush()
      const expected = timing === 'replacement' ? 'B' : null
      assert.equal(app.value.token, expected)
      assert.equal(app.value.me?.userId ?? null, expected)
      assert.equal(app.store.get(tokenKey) ?? null, expected)
      assert.equal(clears, expected ? 0 : 1)
      assert.equal(deletes, success || expected ? 1 : 2)
    })
  }
}

for (const status of [401, 409]) {
  for (const timing of ['during', 'after']) {
    test('unconfirmed ' + status + ' ' + timing + ' failed credential removal', async t => {
      const original = Promise.withResolvers()
      const removal = Promise.withResolvers()
      let deletes = 0
      const app = mount(t, n => n === 1 ? original.promise : denied(503), {
        remove: key => { if (key === tokenKey && ++deletes === 1) return removal.promise },
      })
      await flush()
      const leaving = assert.rejects(app.value.signOut(), /locked/)
      await flush()
      if (timing === 'during') {
        original.resolve(denied(status))
        await flush()
      }
      removal.reject(Error('locked'))
      await leaving
      await flush()
      if (timing === 'after') {
        await app.advance(3000)
        original.resolve(denied(status))
        await flush()
      }
      assert.equal(app.value.token, null)
      assert.equal(app.store.has(tokenKey), false)
      assert.deepEqual(app.push, [])
    })

    test('original ' + status + ' ' + timing + ' failed manual draft cleanup', async t => {
      const original = Promise.withResolvers()
      const cleanup = Promise.withResolvers()
      let damaged = true
      const app = mount(t, n => n === 1 ? original.promise : ok(n === 2 ? 'A' : 'B'), {
        clear: () => { if (damaged) return cleanup.promise },
      })
      await flush()
      app.emit('background', 'active')
      await app.advance(100)
      assert.equal(app.value.me.userId, 'A')
      const leaving = assert.rejects(app.value.signOut(), /damaged/)
      await flush()
      if (timing === 'during') {
        original.resolve(denied(status))
        await flush()
      }
      cleanup.reject(Error('damaged'))
      await leaving
      if (timing === 'after') original.resolve(denied(status))
      await flush()
      assert.equal(app.value.me, null)
      assert.equal(app.value.token, null)
      await assert.rejects(app.value.signIn('B'), /damaged/)
      assert.equal(app.store.get(tokenKey), '')
      damaged = false
      await app.value.signIn('B')
      assert.equal(app.value.me.userId, 'B')
    })
  }
}

test('failed logout cannot publish the cancelled success or deny a new login with the same token', async t => {
  const original = Promise.withResolvers()
  const backup = Promise.withResolvers()
  const app = mount(t, n => {
    if (n === 1) return original.promise
    if (n === 2) return backup.promise
    return n === 3 ? denied(503) : ok('A')
  }, { remove: key => { if (key === tokenKey) throw Error('locked') } })
  await flush()
  app.emit('background', 'active')
  await app.advance(100)
  await assert.rejects(app.value.signOut(), /locked/)
  original.resolve(ok('A'))
  await flush()
  assert.equal(app.value.me, null)
  assert.deepEqual(app.push, [])
  await app.value.signIn('A')
  backup.resolve(denied(401))
  await flush()
  assert.equal(app.value.me.userId, 'A')
  assert.equal(app.store.get(tokenKey), 'A')
  assert.deepEqual(app.push, ['A'])
})
