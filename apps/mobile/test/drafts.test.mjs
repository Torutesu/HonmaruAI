import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'

const source = stripTypeScriptTypes(readFileSync(new URL('../src/lib/drafts.ts', import.meta.url), 'utf8'))
  .replace(/^import \* as SecureStore from 'expo-secure-store'$/m, '')
  .replace(/^export /gm, '')
const start = new Function('SecureStore', source + '\nreturn { saveDraft, loadDraft, clearDrafts }')
const indexKey = 'honmaru.drafts'
const revokedIndex = JSON.stringify(['honmaru.drafts.indexed'])

function setup() {
  const disk = new Map()
  const calls = []
  let beforeCall
  const io = async (operation, key, value) => {
    calls.push({ operation, key, value })
    if (await beforeCall?.(operation, key, value) === 'drop') return
    if (operation === 'get') return disk.get(key) ?? null
    if (operation === 'set') disk.set(key, value)
    if (operation === 'delete') disk.delete(key)
  }
  const fresh = () => start({
    getItemAsync: (key) => io('get', key),
    setItemAsync: (key, value) => io('set', key, value),
    deleteItemAsync: (key) => io('delete', key),
  })
  return { draft: fresh(), fresh, disk, calls, intercept: (fn) => { beforeCall = fn } }
}

test('starts idle saves on the next microtask and coalesces only waiting snapshots of the same draft', async () => {
  const { draft, fresh, calls, intercept } = setup()
  const indexRead = Promise.withResolvers()
  intercept((operation, key) => {
    if (operation === 'get' && key === indexKey) return indexRead.promise
  })
  const first = draft.saveDraft('org', 'room', 'first')
  await Promise.resolve()
  assert.deepEqual(calls.map(({ key }) => key), [indexKey])

  const middle = draft.saveDraft('org', 'room', 'superseded')
  const room = draft.saveDraft('org', 'elsewhere', 'other room')
  const org = draft.saveDraft('another-org', 'room', 'other workspace')
  const legacy = draft.saveDraft('org', 'room', 'other store', 'v2', 'alice')
  const last = draft.saveDraft('org', 'room', 'latest')
  assert.equal(await draft.loadDraft('org', 'room'), 'latest')
  indexRead.resolve()
  await Promise.all([first, middle, last, room, org, legacy])

  assert.deepEqual(calls.filter(({ operation, key }) => operation === 'set' && key !== indexKey)
    .map(({ value }) => value), ['first', 'latest', 'other room', 'other workspace', 'other store'])
  const restarted = fresh()
  assert.equal(await restarted.loadDraft('org', 'room'), 'latest')
  assert.equal(await restarted.loadDraft('org', 'elsewhere'), 'other room')
  assert.equal(await restarted.loadDraft('another-org', 'room'), 'other workspace')
  assert.equal(await restarted.loadDraft('org', 'room', 'v2', 'alice'), 'other store')
})

test('keeps clear after send ahead of a later edit that fails to persist', async () => {
  const { draft, fresh, intercept } = setup()
  await draft.saveDraft('org', 'room', 'sent')
  intercept((operation, _key, value) => {
    if (operation === 'set' && value === 'too large') throw new Error('storage rejected draft')
  })
  const queued = draft.saveDraft('org', 'room', 'superseded by clear')
  const clear = draft.saveDraft('org', 'room', '')
  const save = draft.saveDraft('org', 'room', 'too large')
  await Promise.all([queued, clear, save])

  assert.equal(await draft.loadDraft('org', 'room'), 'too large')
  assert.equal(await fresh().loadDraft('org', 'room'), '')
  await draft.saveDraft('org', 'room', 'retry')
  assert.equal(await fresh().loadDraft('org', 'room'), 'retry')
})

test('a sent draft stays hidden on restart while deletion is suspended or rejected', async () => {
  const { draft, fresh, disk, intercept } = setup()
  await draft.saveDraft('org', 'room', 'sent')
  await draft.saveDraft('another-org', 'room', 'other workspace')
  const [key] = JSON.parse(disk.get(indexKey))
  const deleting = Promise.withResolvers()
  const resume = Promise.withResolvers()
  intercept(async (operation, id) => {
    if (operation === 'delete' && id === key) {
      deleting.resolve()
      await resume.promise
      throw new Error('delete unavailable')
    }
  })

  const clear = draft.saveDraft('org', 'room', '')
  await deleting.promise
  const duringClear = await fresh().loadDraft('org', 'room')
  resume.resolve()
  await clear

  assert.equal(duringClear, '')
  assert.equal(await fresh().loadDraft('org', 'room'), '')
  assert.equal(await fresh().loadDraft('another-org', 'room'), 'other workspace')
  await draft.saveDraft('org', 'room', 'next draft')
  assert.equal(await fresh().loadDraft('org', 'room'), 'next draft')
})

test('clear after send still deletes the item when its index update fails', async () => {
  const { draft, fresh, disk, intercept } = setup()
  await draft.saveDraft('org', 'room', 'sent')
  const [key] = JSON.parse(disk.get(indexKey))
  intercept((operation, id) => {
    if (operation === 'set' && id === indexKey) throw new Error('index unavailable')
  })

  await draft.saveDraft('org', 'room', '')
  assert.equal(disk.has(key), false)
  assert.equal(await fresh().loadDraft('org', 'room'), '')
})

test('sign-out orders old saves, cleanup and new saves even for a reused room key', async () => {
  const { draft, fresh, disk } = setup()
  await draft.saveDraft('org', 'room', 'old')
  await draft.saveDraft('org', 'elsewhere', 'old elsewhere')
  const old = draft.saveDraft('org', 'room', 'first before sign-out')
  const oldLatest = draft.saveDraft('org', 'room', 'queued before sign-out')
  const clear = draft.clearDrafts()
  const read = draft.loadDraft('org', 'elsewhere')
  const newFirst = draft.saveDraft('org', 'room', 'first after sign-out')
  const save = draft.saveDraft('org', 'room', 'new account')
  await Promise.all([old, oldLatest, clear, newFirst, save])

  assert.equal(await read, '')
  const restarted = fresh()
  assert.equal(await restarted.loadDraft('org', 'room'), 'new account')
  assert.equal(await restarted.loadDraft('org', 'elsewhere'), '')
  assert.equal(JSON.parse(disk.get(indexKey)).filter(k => k.startsWith('honmaru.draft.')).length, 1)
})

test('queued edits after a failed sign-out can recover without reopening old drafts', async () => {
  const { draft, fresh, intercept } = setup()
  await draft.saveDraft('old-org', 'other room', 'old account text', 'v2', 'alice')
  await draft.saveDraft('shared-org', 'room', 'old text in the reused room', 'v2', 'alice')
  intercept((operation) => {
    if (operation !== 'get') throw new Error('storage is temporarily read only')
  })

  const clear = draft.clearDrafts()
  const recovered = clear.then(() => intercept(undefined))
  const first = draft.saveDraft('shared-org', 'room', 'first edit', 'v2', 'alice')
  const latest = draft.saveDraft('shared-org', 'room', 'latest edit', 'v2', 'alice')
  const newWorkspace = draft.saveDraft('new-org', 'room', 'new workspace edit', 'v2', 'alice')
  await Promise.all([recovered, first, latest, newWorkspace])

  const reopened = fresh()
  assert.equal(await reopened.loadDraft('old-org', 'other room', 'v2', 'alice'), '')
  assert.equal(await reopened.loadDraft('shared-org', 'room', 'v2', 'alice'), 'latest edit')
  assert.equal(await reopened.loadDraft('new-org', 'room', 'v2', 'alice'), 'new workspace edit')
})

test('later edits preserve new drafts when the sign-out retry fails too', async () => {
  const { draft, fresh, intercept } = setup()
  await draft.saveDraft('old-org', 'room', 'old text', 'v2', 'alice')
  intercept((operation, key, value) => {
    if (operation === 'delete' || (operation === 'set' && (value === '' || (key === indexKey && value === revokedIndex)))) {
      throw new Error('cleanup unavailable')
    }
  })

  await draft.clearDrafts()
  await draft.saveDraft('new-org', 'room', 'first new draft', 'v2', 'alice')
  assert.equal(await fresh().loadDraft('new-org', 'room', 'v2', 'alice'), 'first new draft')

  intercept(undefined)
  await draft.saveDraft('other-org', 'room', 'second new draft', 'v2', 'alice')
  const reopened = fresh()
  assert.equal(await reopened.loadDraft('new-org', 'room', 'v2', 'alice'), 'first new draft')
  assert.equal(await reopened.loadDraft('other-org', 'room', 'v2', 'alice'), 'second new draft')
})

test('a disk read started before sign-out cannot return the previous account’s draft', async () => {
  const { draft, fresh, disk } = setup()
  await draft.saveDraft('org', 'room', 'old')
  const [key] = JSON.parse(disk.get(indexKey))
  const read = Promise.withResolvers()
  const started = Promise.withResolvers()
  // Return a previously fetched value after the account has changed.
  const { loadDraft, clearDrafts } = start({
    getItemAsync: (id) => {
      if (id !== key) return Promise.resolve(disk.get(id) ?? null)
      started.resolve()
      return read.promise
    },
    setItemAsync: async (id, value) => { disk.set(id, value) },
    deleteItemAsync: async (id) => { disk.delete(id) },
  })
  const old = loadDraft('org', 'room')
  await started.promise
  await clearDrafts()
  read.resolve('old')

  assert.equal(await old, '')
  assert.equal(await fresh().loadDraft('org', 'room'), '')
})

test('a dropped item write leaves the previous disk value and the next save survives a restart', async () => {
  const { draft, fresh, intercept } = setup()
  await draft.saveDraft('org', 'room', 'previous')
  intercept((operation, _key, value) => {
    if (operation === 'set' && value === 'dropped') return 'drop'
  })
  await draft.saveDraft('org', 'room', 'dropped')
  assert.equal(await draft.loadDraft('org', 'room'), 'dropped')
  assert.equal(await fresh().loadDraft('org', 'room'), 'previous')

  await draft.saveDraft('org', 'room', 'recovered')
  assert.equal(await fresh().loadDraft('org', 'room'), 'recovered')
})

test('drafts can save again after index corruption without reviving an unindexed draft', async () => {
  for (const damaged of ['[', '{}']) {
    const { draft, disk, fresh, intercept } = setup()
    await draft.saveDraft('org', 'room', 'previous account')
    disk.set(indexKey, damaged)
    assert.equal(await fresh().loadDraft('org', 'room'), '')
    const repair = fresh()
    await repair.saveDraft('org', 'elsewhere', 'new draft')
    assert.equal(await fresh().loadDraft('org', 'elsewhere'), 'new draft')
    await repair.clearDrafts()

    intercept((operation, _key, value) => {
      if (operation === 'set' && value === 'dropped') return 'drop'
    })
    const next = fresh()
    await next.saveDraft('org', 'room', 'dropped')
    assert.equal(await fresh().loadDraft('org', 'room'), '')
    await next.saveDraft('org', 'room', 'recovered')
    assert.equal(await fresh().loadDraft('org', 'room'), 'recovered')
  }
})

test('a mixed index preserves its valid draft keys and sign-out touches only draft storage', async () => {
  const { draft, disk, fresh } = setup()
  await draft.saveDraft('org', 'room', 'old')
  const [key] = JSON.parse(disk.get(indexKey))
  disk.set('unrelated.storage', 'keep')
  disk.set(indexKey, JSON.stringify([key, null, 'unrelated.storage']))

  await draft.saveDraft('org', 'elsewhere', 'new')
  assert.equal(await fresh().loadDraft('org', 'room'), 'old')
  assert.equal(await fresh().loadDraft('org', 'elsewhere'), 'new')

  await draft.clearDrafts()
  assert.deepEqual([...disk], [[indexKey, revokedIndex], ['unrelated.storage', 'keep']])
})

test('a cold read distinguishes a temporarily unavailable index from an empty draft', async () => {
  const { draft, fresh, intercept } = setup()
  await draft.saveDraft('org', 'room', 'kept draft', 'v2', 'alice')
  let failures = 1
  intercept((operation, key) => {
    if (operation === 'get' && key === indexKey && failures > 0) {
      failures--
      throw new Error('index unavailable')
    }
  })

  assert.equal(await fresh().loadDraft('org', 'room', 'v2', 'alice'), 'kept draft')
  failures = 2
  await assert.rejects(fresh().loadDraft('org', 'room', 'v2', 'alice'), /draft index/)
  assert.equal(await fresh().loadDraft('org', 'room', 'v2', 'alice'), 'kept draft')
})

test('a cold read retries an item error and accepts a missing item immediately', async () => {
  const { draft, fresh, disk, intercept } = setup()
  await draft.saveDraft('org', 'room', 'kept draft')
  const [key] = JSON.parse(disk.get(indexKey))
  let reads = 0
  intercept((operation, id) => {
    if (operation === 'get' && id === key && ++reads === 1) throw new Error('item unavailable')
  })

  assert.equal(await fresh().loadDraft('org', 'room'), 'kept draft')
  assert.equal(reads, 2)
  disk.delete(key)
  assert.equal(await fresh().loadDraft('org', 'room'), '')
  assert.equal(reads, 3)
})

test('an earlier draft stays on disk after failed restore and accepts the next edit', async () => {
  const { draft, fresh, disk, intercept } = setup()
  await draft.saveDraft('org', 'room', 'kept draft', 'v2', 'alice')
  const [key] = JSON.parse(disk.get(indexKey))
  const reopened = fresh()
  intercept((operation, id) => {
    if (operation === 'get' && id === key) throw new Error('item unavailable')
  })

  assert.equal(await reopened.loadDraft('org', 'room', 'v2', 'alice'), '')
  intercept(undefined)
  await reopened.saveDraft('org', 'room', '', 'v2', 'alice')
  assert.equal(await fresh().loadDraft('org', 'room', 'v2', 'alice'), 'kept draft')

  await reopened.saveDraft('org', 'room', 'new edit', 'v2', 'alice')
  assert.equal(await fresh().loadDraft('org', 'room', 'v2', 'alice'), 'new edit')
  await reopened.saveDraft('org', 'room', '', 'v2', 'alice')
  assert.equal(await fresh().loadDraft('org', 'room', 'v2', 'alice'), '')
})

test('sign-out hides the previous draft on restart while its deletion is still pending', async () => {
  const { draft, disk, fresh, intercept } = setup()
  await draft.saveDraft('org', 'room', 'previous account')
  const [key] = JSON.parse(disk.get(indexKey))
  const deleting = Promise.withResolvers()
  const finish = Promise.withResolvers()
  intercept(async (operation, id) => {
    if (operation === 'delete' && id === key) {
      deleting.resolve()
      await finish.promise
      throw new Error('delete unavailable')
    }
  })

  const clear = draft.clearDrafts()
  await deleting.promise
  const duringCleanup = await fresh().loadDraft('org', 'room')
  finish.resolve()
  await clear
  assert.equal(duringCleanup, '')
  assert.equal(disk.get(key), 'previous account')
  assert.equal(await fresh().loadDraft('org', 'room'), '')

  const next = fresh()
  await next.saveDraft('org', 'room', 'new account')
  assert.equal(await fresh().loadDraft('org', 'room'), 'new account')
})

test('sign-out revokes the index when storage rejects reading it or silently drops deletion', async () => {
  for (const failure of ['read', 'delete']) {
    const { draft, disk, fresh, intercept } = setup()
    await draft.saveDraft('org', 'room', 'previous account')
    const [key] = JSON.parse(disk.get(indexKey))
    intercept((operation, id) => {
      if (failure === 'read' && operation === 'get' && id === indexKey) throw new Error('index unreadable')
      if (failure === 'delete' && operation === 'delete') return 'drop'
    })

    await fresh().clearDrafts()
    intercept(undefined)
    assert.equal(disk.get(key), 'previous account')
    assert.equal(await fresh().loadDraft('org', 'room'), '')
  }
})

test('clearing blanks the old item when both the index change and item deletion fail', async () => {
  for (const action of ['send', 'sign-out']) {
    for (const failure of ['reject', 'drop']) {
      const { draft, disk, fresh, intercept } = setup()
      await draft.saveDraft('org', 'room', 'previous')
      await draft.saveDraft('org', 'elsewhere', 'another room')
      const [key] = JSON.parse(disk.get(indexKey))
      intercept((operation, id) => {
        if (operation === 'delete' || (operation === 'set' && id === indexKey)) {
          if (failure === 'drop') return 'drop'
          throw new Error('index change and deletion unavailable')
        }
      })

      if (action === 'send') await draft.saveDraft('org', 'room', '')
      else await draft.clearDrafts()
      assert.equal(disk.get(key), '', `${action} with ${failure}`)
      assert.equal(await fresh().loadDraft('org', 'room'), '')
      assert.equal(await fresh().loadDraft('org', 'elsewhere'), action === 'send' ? 'another room' : '')

      intercept(undefined)
      await draft.saveDraft('org', 'room', 'next')
      assert.equal(await fresh().loadDraft('org', 'room'), 'next')
    }
  }
})

test('storage errors keep the index available for a later sign-out cleanup', async () => {
  const { draft, disk, fresh, intercept } = setup()
  await draft.saveDraft('org', 'room', 'old')
  const [key] = JSON.parse(disk.get(indexKey))
  intercept((operation, id) => {
    if (operation === 'get' && id === indexKey) throw new Error('index unavailable')
  })
  await draft.saveDraft('org', 'elsewhere', 'in memory')
  assert.equal(await draft.loadDraft('org', 'elsewhere'), 'in memory')
  assert.equal(await fresh().loadDraft('org', 'elsewhere'), '')
  assert.deepEqual(JSON.parse(disk.get(indexKey)).filter(k => k.startsWith('honmaru.draft.')), [key])

  intercept((operation, id) => {
    if (operation === 'set' && id === indexKey) throw new Error('index write unavailable')
  })
  await draft.saveDraft('org', 'elsewhere', 'still in memory')
  assert.equal(await draft.loadDraft('org', 'elsewhere'), 'still in memory')
  assert.equal(await fresh().loadDraft('org', 'elsewhere'), '')
  assert.equal(disk.size, 2)

  intercept((operation, id) => {
    if (operation === 'delete' || (operation === 'set' && id === indexKey)) throw new Error('storage unavailable')
  })
  await draft.clearDrafts()
  assert.equal(await draft.loadDraft('org', 'room'), '')
  assert.deepEqual(JSON.parse(disk.get(indexKey)).filter(k => k.startsWith('honmaru.draft.')), [key])

  intercept(undefined)
  await draft.clearDrafts()
  assert.equal(await fresh().loadDraft('org', 'room'), '')
  assert.deepEqual([...disk], [[indexKey, revokedIndex]])
})

test('restart recovers the newest saveable edit from a burst', async () => {
  for (const failure of ['reject', 'drop']) {
    const { draft, fresh, intercept } = setup()
    await draft.saveDraft('org', 'room', 'old')
    intercept((op, key, value) => {
      if (op !== 'set' || key === indexKey || value.length <= 8) return
      if (failure === 'drop') return 'drop'
      throw Error('too large')
    })
    await Promise.all(['small', 'newest', 'too large', 'even larger'].map(text =>
      draft.saveDraft('org', 'room', text)))
    assert.equal(await draft.loadDraft('org', 'room'), 'even larger')
    assert.equal(await fresh().loadDraft('org', 'room'), 'newest')
  }
})

test('failed logout and restart cannot leak earlier conversations to another account', async () => {
  const { draft, fresh, intercept } = setup()
  await draft.saveDraft('org', 'room', 'private', 'v2', 'alice')
  intercept(op => { if (op !== 'get') throw Error('locked') })
  await draft.clearDrafts()
  intercept(undefined)
  const next = fresh()
  assert.equal(await next.loadDraft('org', 'room', 'v2', 'bob'), '')
  await next.saveDraft('org', 'room', 'new', 'v2', 'bob')
  assert.equal(await fresh().loadDraft('org', 'room', 'v2', 'alice'), 'private')
  assert.equal(await fresh().loadDraft('org', 'room', 'v2', 'bob'), 'new')
})

test('unowned earlier drafts stay quarantined until logout removes them for rollback', async () => {
  const { draft, disk, fresh } = setup()
  const old = 'honmaru.draft.org_7croom'
  disk.set(old, 'unowned')
  disk.set(indexKey, JSON.stringify([old]))
  assert.equal(await draft.loadDraft('org', 'room', 'v2', 'alice'), '')
  await draft.saveDraft('org', 'room', 'mine', 'v2', 'alice')
  assert.equal(disk.get(old), 'unowned')
  assert.equal(await fresh().loadDraft('org', 'room', 'v2', 'alice'), 'mine')
  await draft.clearDrafts()
  assert.equal(disk.has(old), false)
})

test('a transient index failure does not lose the entire burst', async () => {
  const { draft, fresh, intercept, calls } = setup()
  let failed = false
  intercept((op, key) => {
    if (!failed && op === 'get' && key === indexKey) {
      failed = true
      throw Error('locked')
    }
  })
  await Promise.all(Array.from({ length: 30 }, (_, i) => draft.saveDraft('org', 'room', String(i))))
  assert.equal(await fresh().loadDraft('org', 'room'), '29')
  assert.equal(calls.filter(c => c.operation === 'set' && c.key !== indexKey).length, 1)
})

test('22 small drafts survive a 2048 byte storage limit, send and logout', async () => {
  const { draft, fresh, disk, intercept } = setup()
  intercept((op, key, value) => {
    if (op === 'set' && Buffer.byteLength(value) > 2048) throw Error('too large')
  })
  const rooms = Array.from({ length: 22 }, (_, i) => JSON.stringify(['room-' + 'r'.repeat(36) + i, null]))
  const owner = 'user-' + 'a'.repeat(36)
  for (const room of rooms) await draft.saveDraft('workspace-1234', room, room, 'v2', owner)
  const read = room => fresh().loadDraft('workspace-1234', room, 'v2', owner)
  assert.deepEqual(await Promise.all(rooms.map(read)), rooms)
  await fresh().saveDraft('workspace-1234', rooms[16], '', 'v2', owner)
  assert.equal(await read(rooms[16]), '')
  assert.equal(await read(rooms[21]), rooms[21])
  await fresh().clearDrafts()
  assert.deepEqual([...disk], [[indexKey, revokedIndex]])
})

test('earlier composer saves edits after a failed restore without autosaving the blank box', async () => {
  const { draft, fresh, intercept } = setup()
  const box = JSON.stringify(['room', null])
  await draft.saveDraft('org', box, 'kept', 'v2', 'alice')
  let failures = 2
  intercept((op, key) => {
    if (op === 'get' && key === indexKey && failures-- > 0) throw Error('locked')
  })
  const component = readFileSync(new URL('../src/components/EarlierConversation.tsx', import.meta.url), 'utf8')
  const effects = []
  const restore = stripTypeScriptTypes(component.slice(component.indexOf('  const draftFor'), component.indexOf('  const shown')))
  const render = new Function('useRef', 'useEffect', 'loadDraft', 'saveDraft', 'setDraft', 'setAlsoChannel', 'here', 'box', 'owner', 'draft', restore)
  const ref = { current: null }
  const api = fresh()
  let text = 'other room'
  const draw = () => render(() => ref, effect => effects.push(effect), api.loadDraft, api.saveDraft,
    value => { text = value }, () => {}, 'org', box, 'alice', text)
  draw()
  effects[0]()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(text, '')
  draw()
  effects.at(-1)()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await fresh().loadDraft('org', box, 'v2', 'alice'), 'kept')
  text = 'new edit'
  draw()
  effects.at(-1)()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await fresh().loadDraft('org', box, 'v2', 'alice'), 'new edit')
})

test('logout blanks unowned rollback data when deletion silently fails', async () => {
  const { draft, disk, intercept } = setup()
  const old = 'honmaru.draft.org_7croom'
  disk.set(old, 'private')
  disk.set(indexKey, JSON.stringify([old]))
  intercept((op, key) => { if (op === 'delete' && key === old) return 'drop' })
  await draft.clearDrafts()
  assert.equal(disk.get(old), '')
})

const chatKey = (org, box) => 'honmaru.draft.' + JSON.stringify([org, box])
  .replace(/[^A-Za-z0-9.-]/g, c => '_' + c.charCodeAt(0).toString(16).padStart(4, '0'))

for (const boundary of ['root', 'new page', 'existing page']) {
  test(`burst survives one rejected or silently dropped index write at ${boundary}`, async () => {
    for (const fault of ['reject', 'drop']) {
      const { draft, fresh, disk, intercept } = setup()
      const prefix = 'honmaru.draft.'
      if (boundary !== 'root') {
        const old = prefix + 'x'.repeat(1012 - prefix.length)
        disk.set(indexKey, JSON.stringify([old, old.replaceAll('x', 'y')]))
        disk.set(old, 'kept')
      }
      if (boundary === 'existing page') {
        disk.set(indexKey, JSON.stringify([prefix + 'x'.repeat(2000), indexKey + '.1']))
        disk.set(indexKey + '.1', JSON.stringify([chatKey('org', 'first')]))
        disk.set(chatKey('org', 'first'), 'first')
        disk.set(indexKey + '.recovery.0', JSON.stringify([chatKey('org', 'second')]))
      }
      let failed = false
      intercept((op, key, value) => {
        if (op !== 'set') return
        if (Buffer.byteLength(value) > 2048) throw Error('too large')
        const target = boundary === 'root' ? indexKey : indexKey + '.recovery.0'
        if (failed || key !== target) return
        failed = true
        if (fault === 'drop') return 'drop'
        throw Error('transient failure')
      })
      await Promise.all(Array.from({length: 30}, (_, i) => draft.saveDraft('org', 'room', String(i))))
      assert.equal(failed, true)
      assert.equal(await fresh().loadDraft('org', 'room'), '29')
      if (boundary === 'existing page') assert.equal(await fresh().loadDraft('org', 'first'), 'first')
    }
  })
}

test('upgrade recovers chat items omitted by a full old index and preserves them through a split', async () => {
  const { draft, fresh, disk, intercept } = setup()
  const boxes = Array.from({length: 22}, (_, i) => JSON.stringify(['alice', 'room-' + 'r'.repeat(30) + i, null]))
  const keys = boxes.map(box => chatKey('org', box))
  const kept = []
  for (const key of keys) {
    disk.set(key, 'old')
    if (JSON.stringify([...kept, key]).length <= 2048) kept.push(key)
  }
  assert.ok(kept.length < 22)
  disk.set(indexKey, JSON.stringify(kept))
  intercept((op, key, value) => {
    if (op === 'set' && Buffer.byteLength(value) > 2048) throw Error('too large')
  })
  for (const box of boxes) assert.equal(await draft.loadDraft('org', box), 'old')
  for (let i = 0; i < 3; i++) await draft.saveDraft('org', 'new-' + i, 'new')
  for (const box of boxes) assert.equal(await fresh().loadDraft('org', box), 'old')
  for (let i = 0; i < 3; i++) assert.equal(await fresh().loadDraft('org', 'new-' + i), 'new')
})

test('logout removes legacy text before revoking its only lookup and retries unreadable cleanup', async () => {
  for (const unreadable of [false, true]) {
    const { draft, fresh, disk, intercept } = setup()
    const old = 'honmaru.draft.org_7croom'
    disk.set(old, 'private')
    disk.set(indexKey, JSON.stringify([old]))
    let exposed = false
    intercept((op, key) => {
      if (key !== indexKey) return
      if (op === 'get' && unreadable) throw Error('locked')
      if (op !== 'get' && disk.get(old)) exposed = true
    })
    await draft.clearDrafts()
    intercept(undefined)
    await fresh().loadDraft('org', 'room', 'v2', 'bob')
    assert.equal(exposed, false)
    assert.ok(!disk.get(old))
  }
})

test('interrupting logout at first item deletion cannot expose another legacy box on rollback', async () => {
  const { draft, disk, intercept } = setup()
  const keys = ['honmaru.draft.org_7cone', 'honmaru.draft.org_7ctwo']
  disk.set(indexKey, JSON.stringify(keys))
  for (const key of keys) disk.set(key, 'private')
  const paused = Promise.withResolvers()
  const resume = Promise.withResolvers()
  intercept(async (op, key) => {
    if (op === 'delete' && keys.includes(key)) {
      paused.resolve()
      await resume.promise
    }
  })
  const logout = draft.clearDrafts()
  await paused.promise
  const visible = keys.filter(key => disk.get(key))
  resume.resolve()
  await logout
  assert.deepEqual(visible, [])
})

test('send and logout retry failed index updates when deletion is dropped', async () => {
  for (const action of ['send', 'logout']) {
    const { draft, fresh, disk, intercept } = setup()
    await draft.saveDraft('org', 'room', 'old')
    let attempts = 0
    intercept((op, key) => {
      if (op === 'delete') return 'drop'
      if (op === 'set' && key === indexKey && ++attempts === 1) return 'drop'
    })
    if (action === 'send') await draft.saveDraft('org', 'room', '')
    else await draft.clearDrafts()
    assert.equal(attempts, 2)
    assert.equal(await fresh().loadDraft('org', 'room'), '')
    assert.ok(!disk.get(indexKey).includes('honmaru.draft.'))
  }
})

test('sending all 15 indexed drafts keeps the seven overflow drafts readable after restart', async () => {
  const { draft, fresh, disk, intercept } = setup()
  const boxes = Array.from({ length: 22 }, (_, i) => JSON.stringify(['alice', 'room-rrrrr' + i, null]))
  const keys = boxes.map(box => chatKey('org', box))
  for (const key of keys) disk.set(key, 'old')
  disk.set(indexKey, JSON.stringify(keys.slice(0, 15)))
  intercept((op, key, value) => {
    if (op === 'set' && Buffer.byteLength(value) > 2048) throw Error('too large')
  })
  for (const box of boxes.slice(0, 15)) await draft.saveDraft('org', box, '')
  const restarted = fresh()
  for (const box of boxes.slice(15)) assert.equal(await restarted.loadDraft('org', box), 'old')
  for (const box of boxes.slice(0, 15)) assert.equal(await restarted.loadDraft('org', box), '')
  await restarted.clearDrafts()
  for (const box of boxes.slice(15)) assert.equal(await fresh().loadDraft('org', box), '')
})

test('one failed verification read preserves the first burst without rewriting it', async () => {
  const { draft, fresh, calls, intercept } = setup()
  const key = chatKey('org', 'room')
  let failed = false
  intercept((op, id) => {
    if (op === 'get' && id === key && !failed) {
      failed = true
      throw Error('locked')
    }
  })
  await Promise.all(Array.from({ length: 30 }, (_, i) => draft.saveDraft('org', 'room', String(i))))
  assert.equal(failed, true)
  assert.equal(await fresh().loadDraft('org', 'room'), '29')
  assert.equal(calls.filter(call => call.operation === 'set' && call.key === key).length, 1)
})

test('missing index recovers only owned chat drafts, including after another save', async () => {
  const { draft, fresh, disk } = setup()
  const box = JSON.stringify(['alice', 'room', null])
  disk.set(chatKey('org', box), 'mine')
  disk.set(chatKey('org', 'room'), 'unknown')
  disk.set('honmaru.draft.org_7croom', 'unowned')
  assert.equal(await draft.loadDraft('org', box), 'mine')
  await draft.saveDraft('org', 'elsewhere', 'new')
  const reopened = fresh()
  assert.equal(await reopened.loadDraft('org', box), 'mine')
  assert.equal(await reopened.loadDraft('org', JSON.stringify(['bob', 'room', null])), '')
  assert.equal(await reopened.loadDraft('org', 'room'), '')
  assert.equal(await reopened.loadDraft('org', 'room', 'v2', 'bob'), '')
  await reopened.clearDrafts()
  assert.equal(await fresh().loadDraft('org', box), '')
})

test('logout with a missing index prevents recovery of unseen owned text', async () => {
  const { draft, fresh, disk } = setup()
  const box = JSON.stringify(['alice', 'room', null])
  disk.set(chatKey('org', box), 'old')
  await draft.clearDrafts()
  assert.equal(await fresh().loadDraft('org', box), '')
})

test('old client sent 15 indexed drafts before upgrade leaving seven owned drafts', async () => {
  const { draft, disk } = setup()
  disk.set(indexKey, '[]')
  for (let i = 15; i < 22; i++) {
    const box = JSON.stringify(['alice', 'room-rrrrr' + i, null])
    disk.set(chatKey('org', box), 'old')
    assert.equal(await draft.loadDraft('org', box), 'old')
  }
})

test('interruption immediately after the first text write preserves the burst', async () => {
  for (const afterLogout of [false, true]) {
    const { draft, fresh, disk, intercept } = setup()
    if (afterLogout) await draft.clearDrafts()
    const box = JSON.stringify(['alice', 'room', null])
    const key = chatKey('org', box)
    let snapshot
    intercept(() => {
      if (!snapshot && disk.has(key)) snapshot = new Map(disk)
    })
    await Promise.all(Array.from({ length: 30 }, (_, i) => draft.saveDraft('org', box, String(i))))
    assert.ok(snapshot)
    disk.clear()
    for (const [id, value] of snapshot) disk.set(id, value)
    assert.equal(await fresh().loadDraft('org', box), '29')
  }
})

test('rollback logout can still find every indexed unowned draft after paging', async () => {
  for (const bytes of [1995, 2048]) {
    const { draft, fresh, disk, intercept } = setup()
    const old = 'honmaru.draft.org_7cgeneral'
    const boxes = Array.from({ length: 14 }, (_, i) => JSON.stringify(['A', 'room-' + 'r'.repeat(14) + i, null]))
    const keys = boxes.map(box => chatKey('org', box))
    const padding = bytes - JSON.stringify([...keys, old]).length
    boxes[0] = JSON.stringify(['A', 'room-' + 'r'.repeat(14 + padding) + '0', null])
    keys[0] = chatKey('org', boxes[0])
    disk.set(indexKey, JSON.stringify([...keys, old]))
    assert.equal(disk.get(indexKey).length, bytes)
    disk.set(old, 'private')
    for (const key of keys) disk.set(key, 'kept')
    intercept((op, id, value) => {
      if (op === 'set' && Buffer.byteLength(value) > 2048) throw Error('too large')
    })
    await draft.saveDraft('org', 'next', 'new')
    assert.equal(await fresh().loadDraft('org', 'next'), 'new')
    for (const box of boxes) assert.equal(await fresh().loadDraft('org', box), 'kept')
    // The old client only deletes keys listed directly in the root.
    for (const key of JSON.parse(disk.get(indexKey))) disk.delete(key)
    assert.equal(disk.has(old), false)
  }
})

test('unreadable index verification cannot discard the first burst', async () => {
  for (const afterLogout of [false, true]) {
    const { draft, fresh, disk, intercept } = setup()
    if (afterLogout) await draft.clearDrafts()
    const box = JSON.stringify(['alice', 'room', null])
    let failures = 0
    intercept((op, key) => {
      if (op === 'get' && key === indexKey && disk.get(key)?.includes(chatKey('org', box))) {
        failures++
        throw Error('read unavailable')
      }
    })
    await Promise.all(Array.from({ length: 30 }, (_, i) => draft.saveDraft('org', box, String(i))))
    intercept(undefined)
    assert.equal(failures, 2)
    assert.equal(await fresh().loadDraft('org', box), '29')
  }
})

test('an entirely unowned full root stays intact while owned chat uses overflow recovery', async () => {
  const { draft, disk, fresh } = setup()
  const old = 'honmaru.draft.org_7c'.padEnd(2044, 'x')
  disk.set(old, 'private')
  disk.set(indexKey, JSON.stringify([old]))
  const box = JSON.stringify(['alice', 'room', null])
  await draft.saveDraft('org', box, 'mine')
  assert.equal(await fresh().loadDraft('org', box), 'mine')
  assert.deepEqual(JSON.parse(disk.get(indexKey)), [old])
  await draft.clearDrafts()
  assert.equal(await fresh().loadDraft('org', box), '')
  assert.equal(disk.has(old), false)
})

for (const boundary of ['child', 'tail']) {
  test(`a full root stays byte-identical without reading or publishing a ${boundary}`, async () => {
    for (const strict of [false, true]) {
      const { draft, fresh, disk, intercept } = setup()
      const legacy = 'honmaru.draft.org_7cgeneral'
      const box = JSON.stringify(['alice', 'new', null])
      const old = 'x'.repeat(boundary === 'child' ? 980 : 1890)
      const kept = chatKey('org', old)
      const root = [kept, legacy, ...(strict ? JSON.parse(revokedIndex) : [])]
      root.push('honmaru.draft.' + 'z'.repeat(2048 - JSON.stringify(root).length - 17))
      assert.equal(JSON.stringify(root).length, 2048)
      disk.set(indexKey, JSON.stringify(root))
      disk.set(kept, 'old')
      disk.set(legacy, 'private')
      const failed = indexKey + (boundary === 'tail' ? '.2' : '.1')
      let faults = 0
      intercept((op, id, value) => {
        if (op === 'set' && Buffer.byteLength(value) > 2048) throw Error('too large')
        if (op === 'get' && id === failed) {
          faults++
          throw Error('unreadable page')
        }
      })
      await Promise.all(Array.from({ length: 30 }, (_, i) => draft.saveDraft('org', box, String(i))))
      assert.equal(faults, 0)
      assert.equal(disk.get(indexKey), JSON.stringify(root))
      assert.equal(await fresh().loadDraft('org', box), '29')
      assert.equal(await fresh().loadDraft('org', old), 'old')
      assert.equal(await fresh().loadDraft('org', JSON.stringify(['bob', 'new', null])), '')
      assert.ok(JSON.parse(disk.get(indexKey)).includes(legacy))
      await fresh().clearDrafts()
      assert.equal(await fresh().loadDraft('org', box), '')
      assert.equal(disk.has(legacy), false)
    }
  })
}

test('when neither child verifies, keep the original root and recover only owned chat', async () => {
  const { draft, fresh, disk, intercept } = setup()
  const box = JSON.stringify(['alice', 'room', null])
  const old = chatKey('org', 'x'.repeat(1950))
  const root = JSON.stringify([old, 'honmaru.draft.org_7cgeneral'])
  disk.set(indexKey, root)
  disk.set(old, 'kept')
  intercept((op, id) => {
    if (op === 'get' && [indexKey + '.1', indexKey + '-1'].includes(id)) throw Error('locked')
  })
  await Promise.all(Array.from({ length: 30 }, (_, i) => draft.saveDraft('org', box, String(i))))
  assert.equal(disk.get(indexKey), root)
  assert.equal(await fresh().loadDraft('org', box), '29')
  assert.equal(await fresh().loadDraft('org', 'x'.repeat(1950)), 'kept')
  await fresh().clearDrafts()
  assert.equal(await fresh().loadDraft('org', box), '')
})

for (const failure of ['initial reads', 'queued reads', 'overflow lookup', 'parent drops', 'text drop', 'text rejection']) {
  test(`owned drafts survive ${failure} and still clear on send and logout`, async () => {
    for (const action of ['send', 'logout']) {
      const { draft, fresh, disk, intercept } = setup()
      const box = JSON.stringify(['alice', 'new', null])
      const key = chatKey('org', box)
      const old = chatKey('org', 'kept')
      const root = [old, 'honmaru.draft.org_7cgeneral', 'honmaru.drafts.indexed']
      if (failure !== 'parent drops') root.push('honmaru.draft.' + 'x'.repeat(2048 - JSON.stringify(root).length - 17))
      disk.set(indexKey, JSON.stringify(root))
      disk.set(old, 'old')
      let faults = 0
      intercept((op, id, value) => {
        if (op === 'set' && Buffer.byteLength(value) > 2048) throw Error('too large')
        if (op === 'get' && id === indexKey && faults < 2 &&
          (failure === 'initial reads' || (failure === 'queued reads' && disk.has(key)))) {
          faults++
          throw Error('locked')
        }
        if (failure === 'overflow lookup' && op === 'get' && id === indexKey + '.recovery.0' && faults === 0) {
          faults++
          throw Error('locked')
        }
        if (failure === 'parent drops' && op === 'set' && id === indexKey) {
          faults++
          return 'drop'
        }
        if (failure.startsWith('text') && op === 'set' && id === key && !faults++) {
          if (failure === 'text drop') return 'drop'
          throw Error('busy')
        }
      })
      const saves = []
      for (let i = 0; i < 30; i++) {
        saves.push(draft.saveDraft('org', box, String(i)))
        if (failure === 'queued reads' && !i) await Promise.resolve()
      }
      await Promise.all(saves)
      if (failure === 'queued reads') assert.equal(faults, 0, 'reuse successful registration')
      else assert.ok(faults > 0)
      intercept(undefined)
      assert.equal(await fresh().loadDraft('org', box), '29')
      assert.equal(await fresh().loadDraft('org', JSON.stringify(['bob', 'new', null])), '')
      assert.equal(await fresh().loadDraft('org', 'kept'), 'old')
      if (action === 'send') await fresh().saveDraft('org', box, '')
      else await fresh().clearDrafts()
      assert.equal(await fresh().loadDraft('org', box), '')
      assert.equal(await fresh().loadDraft('org', 'kept'), action === 'send' ? 'old' : '')
    }
  })
}

test('post-logout recovery spans multiple pages and keeps later rooms after earlier sends', async () => {
  const { draft, disk, fresh, intercept } = setup()
  await draft.clearDrafts()
  intercept((op, key, value) => {
    if (op === 'set' && key === indexKey) return 'drop'
    if (op === 'set' && Buffer.byteLength(value) > 2048) throw Error('too large')
  })
  const rooms = Array.from({ length: 22 }, (_, i) => JSON.stringify(['alice', 'room-rrrrr' + i, null]))
  for (const box of rooms) await draft.saveDraft('org', box, box)
  intercept(undefined)
  for (const box of rooms) assert.equal(await fresh().loadDraft('org', box), box)
  for (const box of rooms.slice(0, 15)) await fresh().saveDraft('org', box, '')
  for (const box of rooms.slice(15)) assert.equal(await fresh().loadDraft('org', box), box)
  await fresh().clearDrafts()
  assert.deepEqual([...disk], [[indexKey, revokedIndex]])
})

test('a delayed earlier restore cannot replace an edit', async () => {
  const { draft, fresh, intercept } = setup()
  const box = JSON.stringify(['room', null])
  const hold = Promise.withResolvers()
  intercept((op, key) => op === 'get' && key === indexKey ? hold.promise : undefined)
  const component = readFileSync(new URL('../src/components/EarlierConversation.tsx', import.meta.url), 'utf8')
  const code = stripTypeScriptTypes(component.slice(component.indexOf('  const draftFor'), component.indexOf('  const shown')))
  const render = new Function('useRef', 'useEffect', 'loadDraft', 'saveDraft', 'setDraft', 'setAlsoChannel', 'here', 'box', 'owner', 'draft', code)
  const effects = []
  const ref = { current: null }
  let text = ''
  const draw = () => render(() => ref, effect => effects.push(effect), draft.loadDraft, draft.saveDraft,
    value => { text = value }, () => {}, 'org', box, 'alice', text)
  draw()
  effects[0]()
  effects[1]()
  await new Promise(resolve => setImmediate(resolve))
  text = 'typed'
  draw()
  effects.at(-1)()
  hold.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(text, 'typed')
  assert.equal(await fresh().loadDraft('org', box, 'v2', 'alice'), text)
})

test('downgrade logout removes the same 15 chats as the original client', async () => {
  for (const count of [15, 22]) {
    const { draft, fresh, disk } = setup()
    await draft.clearDrafts()
    const boxes = Array.from({ length: count }, (_, i) => JSON.stringify(['alice', 'room-rrrrr' + i, null]))
    for (const box of boxes) await draft.saveDraft('org', box, 'mine')
    const expected = boxes.slice(0, 15).map(box => chatKey('org', box))
    assert.equal(disk.get(indexKey), JSON.stringify(expected))
    for (const key of JSON.parse(disk.get(indexKey))) disk.delete(key)
    disk.delete(indexKey)
    for (const [i, box] of boxes.entries()) assert.equal(await fresh().loadDraft('org', box), i < 15 ? '' : 'mine')
    assert.equal(boxes.filter(box => disk.has(chatKey('org', box))).length, count - 15)
  }
})

for (const failure of ['three reads', 'directory read', 'directory drop', 'item verification', 'parent and directory']) {
  test(`cold restart immediately after writing text survives ${failure}`, async () => {
    const { draft, fresh, disk, intercept } = setup()
    await draft.clearDrafts()
    const api = fresh()
    const box = JSON.stringify(['alice', 'room', null])
    const key = chatKey('org', box)
    let snapshot
    let reads = 0, roots = 0, directory = 0, item = 0
    intercept((op, id) => {
      if (disk.has(key) && !snapshot) snapshot = new Map(disk)
      if (failure === 'three reads') {
        if (op === 'get' && reads++ < 3) throw Error('busy')
        return
      }
      if (failure === 'parent and directory') {
        if (id === indexKey && op === 'set' && roots++ < 2) return 'drop'
      } else if (op === 'get' && id === indexKey && roots++ < 2) throw Error('busy')
      if (id === indexKey + '.recovery.0') {
        if (failure === 'directory drop' && op === 'set' && directory++ < 2) return 'drop'
        if (failure.includes('directory') && failure !== 'directory drop' && op === 'get' && !directory++) throw Error('busy')
      }
      if (failure === 'item verification' && id === key && op === 'get' && item++ < 2) throw Error('busy')
    })
    await Promise.all(Array.from({ length: 30 }, (_, i) => api.saveDraft('org', box, String(i))))
    intercept(undefined)
    assert.equal(await fresh().loadDraft('org', box), '29')
    assert.ok(snapshot)
    disk.clear()
    for (const [id, value] of snapshot) disk.set(id, value)
    assert.equal(await fresh().loadDraft('org', box), '29')
  })
}

test('logout still deletes indexed text when the independent directory cannot be read', async () => {
  const { draft, fresh, disk, intercept } = setup()
  const box = JSON.stringify(['alice', 'room', null])
  await draft.saveDraft('org', box, 'private')
  intercept((op, id) => {
    if (op === 'get' && id === indexKey + '.recovery.0') throw Error('busy')
  })
  await fresh().clearDrafts()
  assert.ok(!disk.get(chatKey('org', box)))
  intercept(undefined)
  assert.equal(await fresh().loadDraft('org', box), '')
})

test('a cold burst keeps its ordered saves through a read outage', async () => {
  for (const outage of [4, 6]) {
    const { draft, fresh, intercept } = setup()
    await draft.clearDrafts()
    const cold = fresh()
    const box = JSON.stringify(['alice', 'room', null])
    let failures = 0
    intercept(op => {
      if (op === 'get' && failures < outage) {
        failures++
        throw Error('locked')
      }
    })
    await Promise.all(Array.from({ length: 30 }, (_, i) => cold.saveDraft('org', box, String(i))))
    intercept(undefined)
    assert.equal(await fresh().loadDraft('org', box), '29')
  }
})

test('a single edit to a restored chat survives unavailable reads', async () => {
  const { draft, fresh, intercept } = setup()
  const box = JSON.stringify(['alice', 'room', null])
  await draft.saveDraft('org', box, 'old')
  const cold = fresh()
  assert.equal(await cold.loadDraft('org', box), 'old')
  intercept(op => { if (op === 'get') throw Error('locked') })
  await cold.saveDraft('org', box, 'mine')
  intercept(undefined)
  assert.equal(await fresh().loadDraft('org', box), 'mine')
})

test('30 spaced edits to an overflow draft use at most 30 reads', async () => {
  const { draft, fresh, calls } = setup()
  await draft.clearDrafts()
  const boxes = Array.from({ length: 22 }, (_, i) => JSON.stringify(['alice', 'room-rrrrr' + i, null]))
  for (const box of boxes) await draft.saveDraft('org', box, 'old')
  const cold = fresh()
  calls.length = 0
  for (let i = 0; i < 30; i++) await cold.saveDraft('org', boxes[21], String(i))
  assert.ok(calls.filter(call => call.operation === 'get').length <= 30)
  assert.equal(await fresh().loadDraft('org', boxes[21]), '29')
})

test('thread typing during restore never copies the previous channel into a reply', async () => {
  const { draft, fresh, intercept } = setup()
  const box = JSON.stringify(['room', 'T'])
  await draft.saveDraft('org', box, 'existing reply', 'v2', 'alice')
  const api = fresh()
  const hold = Promise.withResolvers()
  intercept((op, key) => op === 'get' && key === indexKey ? hold.promise : undefined)
  const component = readFileSync(new URL('../src/components/EarlierConversation.tsx', import.meta.url), 'utf8')
  const code = stripTypeScriptTypes(component.slice(component.indexOf('  const draftFor'), component.indexOf('  const shown')))
  const render = new Function('useRef', 'useEffect', 'loadDraft', 'saveDraft', 'setDraft', 'setAlsoChannel', 'here', 'box', 'owner', 'draft', code + '\nreturn editDraft')
  const effects = []
  const ref = { current: null }
  let text = 'channel text'
  const draw = () => render(() => ref, effect => effects.push(effect), api.loadDraft, api.saveDraft,
    value => { text = value }, () => {}, 'org', box, 'alice', text)
  const edit = draw()
  effects[0]()
  effects[1]()
  assert.equal(text, '')
  edit(text + '!')
  draw()
  effects.at(-1)()
  hold.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(text, 'existing reply!')
  assert.equal(await fresh().loadDraft('org', box, 'v2', 'alice'), text)
})
