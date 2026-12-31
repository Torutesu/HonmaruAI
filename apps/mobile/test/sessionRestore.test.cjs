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

function mount(t, fetchPlan, { save, logout } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const store = new Map([[tokenKey, 'A'], [orgKey, 'A']])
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
    getItemAsync: async key => store.get(key) ?? null,
    setItemAsync: async (key, entry) => {
      await save?.(key, entry)
      store.set(key, entry)
    },
    deleteItemAsync: async key => { store.delete(key) },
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
    './drafts': { clearDrafts: async () => {} },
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
    pending[2 - winner].resolve(denied(401))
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
