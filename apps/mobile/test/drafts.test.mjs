import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'

const source = stripTypeScriptTypes(readFileSync(new URL('../src/lib/drafts.ts', import.meta.url), 'utf8'))
  .replace(/^import \* as SecureStore from 'expo-secure-store'$/m, '')
  .replace(/^export /gm, '')
const start = new Function('SecureStore', source + '\nreturn { saveDraft, loadDraft, clearDrafts }')
const indexKey = 'honmaru.drafts'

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

const burst = draft => Promise.all(Array.from({ length: 30 }, (_, i) =>
  draft.saveDraft('org', 'room', String(i))))

test('queued edits share confirmed index reads and preserve every write', async () => {
  const { draft, fresh, calls } = setup()
  await burst(draft)
  assert.deepEqual(calls.filter(c => c.operation === 'set' && c.key !== indexKey).map(c => c.value), Array.from({ length: 30 }, (_, i) => String(i)))
  assert.equal(calls.filter(c => c.operation === 'get').length, 2)
  assert.equal(await fresh().loadDraft('org', 'room'), '29')
  calls.length = 0
  for (let i = 0; i < 30; i++) await draft.saveDraft('org', 'room', String(i))
  assert.equal(calls.filter(c => c.operation === 'get').length, 30)
  assert.equal(calls.filter(c => c.operation === 'set').length, 30)
})

test('an active save, another box, send and logout each end a batch', async () => {
  const { draft, fresh, calls, intercept } = setup()
  const gate = Promise.withResolvers()
  intercept((op, key) => op === 'get' && key === indexKey ? gate.promise : undefined)
  const first = draft.saveDraft('org', 'room', 'started')
  await Promise.resolve()
  const jobs = [first, burst(draft), draft.saveDraft('org', 'room', 'other', 'v2'),
    draft.saveDraft('org', 'room', 'sent'), draft.saveDraft('org', 'room', ''),
    draft.saveDraft('org', 'room', 'before logout'), draft.clearDrafts(),
    draft.saveDraft('org', 'room', 'during logout')]
  gate.resolve()
  await Promise.all(jobs)
  assert.equal(await fresh().loadDraft('org', 'room'), '')
  await draft.saveDraft('org', 'room', 'after logout')
  assert.deepEqual(calls.filter(c => c.operation === 'set' && c.key !== indexKey).map(c => c.value),
    ['started', ...Array.from({ length: 30 }, (_, i) => String(i)), 'other', 'sent', 'before logout', 'during logout', 'after logout'])
  assert.equal(await fresh().loadDraft('org', 'room'), 'after logout')
  assert.equal(await fresh().loadDraft('org', 'room', 'v2'), '')
})

test('read outages cannot prevent a first edit or a queued save from reaching storage', async () => {
  for (const single of [true, false]) {
    const { draft, fresh, intercept } = setup()
    let faults = 0
    intercept(op => { if (op === 'get' && faults++ < 6) throw Error('busy') })
    if (single) await draft.saveDraft('org', 'room', '29')
    else await burst(draft)
    intercept(undefined)
    assert.equal(await fresh().loadDraft('org', 'room'), '29')
  }
})

test('rejected and silently dropped writes preserve the original write count', async () => {
  for (const fault of ['reject', 'drop']) for (const target of ['text', 'index']) {
    const { draft, fresh, calls, intercept } = setup()
    let faults = 0
    intercept((op, key) => {
      if (op !== 'set' || (key === indexKey) !== (target === 'index') || faults++ >= 10) return
      if (fault === 'drop') return 'drop'
      throw Error('busy')
    })
    await burst(draft)
    assert.ok(calls.filter(c => c.operation === 'get').length <= 30)
    assert.equal(calls.filter(c => c.operation === 'set' && c.key !== indexKey).length, 30)
    assert.equal(await fresh().loadDraft('org', 'room'), '29')
    await fresh().clearDrafts()
    assert.equal(await fresh().loadDraft('org', 'room'), '')
  }
})

test('oversized edits preserve the last accepted draft without undoing send', async () => {
  for (const fault of ['reject', 'drop']) {
    const { draft, fresh, intercept } = setup()
    const full = '🦊'.repeat(512)
    intercept((op, key, value) => {
      if (op !== 'set' || Buffer.byteLength(value) <= 2048) return
      if (fault === 'drop') return 'drop'
      throw Error('too large')
    })
    const save = text => draft.saveDraft('org', 'room', text)
    await Promise.all([save('small'), save(full), save(full + '!')])
    assert.equal(await fresh().loadDraft('org', 'room'), full)
    await Promise.all([save('sent'), save(''), save(full + '!')])
    assert.equal(await fresh().loadDraft('org', 'room'), '')
  }
})

test('every interruption preserves the original logout boundary for an earlier conversation', async () => {
  for (const count of [2, 3, 30]) for (const failure of ['none', 'reject', 'drop']) {
    const { draft, fresh, disk, intercept } = setup()
    const snapshots = []
    let attempted = false
    intercept((op, key) => {
      snapshots.push(new Map(disk))
      if (op === 'set' && key === indexKey && !attempted) {
        attempted = true
        if (failure === 'reject') throw Error('busy')
        if (failure === 'drop') return 'drop'
      }
    })
    await Promise.all(Array.from({ length: count }, (_, i) => draft.saveDraft('org', 'room', String(i), 'v2')))
    intercept(undefined)
    assert.equal(await fresh().loadDraft('org', 'room', 'v2'), String(count - 1))
    snapshots.push(new Map(disk))
    for (const [completed, snapshot] of snapshots.entries()) {
      disk.clear()
      for (const [key, value] of snapshot) disk.set(key, value)
      await fresh().clearDrafts()
      const remaining = await fresh().loadDraft('org', 'room', 'v2')
      // As on main, text is unregistered between its write and the first
      // successful index update (operation 3, or 6 if the first failed).
      const unregistered = completed >= 2 && completed < (failure === 'none' ? 3 : 6)
      assert.equal(Boolean(remaining), unregistered, failure + ' after ' + completed)
    }
  }
})

test('persistent rejection of final small edits preserves the newest accepted predecessor', async () => {
  for (const mode of ['reject', 'drop']) for (const count of [2, 3, 4, 30]) {
    for (const existing of [false, true]) {
      const { draft, fresh, intercept } = setup()
      if (existing) await draft.saveDraft('org', 'room', 'old')
      intercept((op, key, value) => {
        if (op !== 'set' || key === indexKey || !value.startsWith('bad')) return
        if (mode === 'drop') return 'drop'
        throw Error('rejected')
      })
      const edits = Array.from({ length: count }, (_, i) => i < Math.ceil(count / 2) ? String(i) : 'bad' + i)
      await Promise.all(edits.map(value => draft.saveDraft('org', 'room', value)))
      assert.equal(await fresh().loadDraft('org', 'room'), String(Math.ceil(count / 2) - 1))
    }
  }
})

test('a temporary outage followed by a rejected final value preserves the preceding edit', async () => {
  const { draft, fresh, intercept } = setup()
  await draft.saveDraft('org', 'room', 'old')
  let failures = 0
  intercept((op, key, value) => {
    if (op === 'set' && key !== indexKey && (failures++ < 4 || value === '29')) return 'drop'
  })
  await burst(draft)
  assert.equal(await fresh().loadDraft('org', 'room'), '28')
})

test('an earlier conversation restored during logout cannot queue a save behind cleanup', async () => {
  const { draft, fresh, intercept } = setup()
  await draft.saveDraft('org', 'other', 'first')
  await draft.saveDraft('org', 'room', 'Alice private', 'v2')
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  intercept((op, id) => {
    if (op === 'delete' && !id.endsWith('room') && id !== indexKey) {
      entered.resolve()
      return resume.promise
    }
  })
  const logout = draft.clearDrafts()
  await entered.promise
  const restored = await draft.loadDraft('org', 'room', 'v2')
  assert.equal(restored, 'Alice private')
  const autosave = draft.saveDraft('org', 'room', restored, 'v2')
  await new Promise(resolve => setImmediate(resolve))
  resume.resolve()
  await Promise.all([logout, autosave])
  assert.equal(await fresh().loadDraft('org', 'room', 'v2'), '')
})

test('a dropped final edit and unreadable verification retain the previous valid edit', async () => {
  for (const existing of [false, true]) {
    const { draft, fresh, intercept } = setup()
    if (existing) await draft.saveDraft('org', 'room', 'old')
    intercept((op, key, value) => {
      if (key === indexKey) return
      if (op === 'get') throw Error('busy')
      if (op === 'set' && value === 'last') return 'drop'
    })
    await Promise.all(['a', 'ab', 'abc', 'abcd', 'last'].map(value => draft.saveDraft('org', 'room', value)))
    intercept(undefined)
    assert.equal(await fresh().loadDraft('org', 'room'), 'abcd')
  }
})

test('unreadable verification and subsequent write failures never roll back the latest edit', async () => {
  for (const mode of ['reject', 'drop']) {
    const { draft, fresh, intercept } = setup()
    await draft.saveDraft('org', 'room', 'old')
    let writes = 0
    intercept((op, key) => {
      if (key === indexKey) return
      if (op === 'get') throw Error('unreadable')
      if (op === 'set' && ++writes > 4) {
        if (mode === 'drop') return 'drop'
        throw Error('busy')
      }
    })
    await Promise.all(['a', 'ab', 'abc', 'abcd'].map(value => draft.saveDraft('org', 'room', value)))
    intercept(undefined)
    assert.equal(await fresh().loadDraft('org', 'room'), 'abcd')
  }
})

test('a read failure after the latest write never causes an older write', async () => {
  for (const drop of [false, true]) {
    const { draft, fresh, intercept } = setup()
    await draft.saveDraft('org', 'room', 'old')
    let attempted = false
    const later = []
    intercept((op, key, value) => {
      if (key === indexKey) return
      if (attempted && op === 'get') throw Error('read failed')
      if (op === 'set') {
        if (attempted) later.push(value)
        if (value === '29') {
          if (attempted) return 'drop'
          attempted = true
          if (drop) return 'drop'
        }
      }
    })
    await burst(draft)
    intercept(undefined)
    assert.equal(await fresh().loadDraft('org', 'room'), drop ? '28' : '29')
    assert.ok(later.every(value => value === '29'))
  }
})

test('two silent drops and a failed read preserve the last accepted edit', async () => {
  for (const store of ['chat', 'v2']) {
    const { draft, fresh, intercept } = setup()
    await draft.saveDraft('org', 'room', 'seed', store)
    let dropped = false
    intercept((op, key, value) => {
      if (key === indexKey) return
      if (op === 'set' && value.length > 2) {
        dropped = true
        return 'drop'
      }
      if (op === 'get' && dropped) {
        dropped = false
        throw Error('busy')
      }
    })
    await Promise.all(['a', 'ab', 'abc', 'abcd'].map(value => draft.saveDraft('org', 'room', value, store)))
    intercept(undefined)
    assert.equal(await fresh().loadDraft('org', 'room', store), 'ab')
  }
})

test('saves during logout recheck registration so a second clear removes them', async () => {
  for (const store of ['chat', 'v2']) for (const count of [4, 30]) {
    const { draft, fresh, intercept } = setup()
    intercept(() => new Promise(resolve => setImmediate(resolve)))
    await draft.saveDraft('org', 'room', 'seed', store)
    await Promise.all([draft.clearDrafts(), ...Array.from({ length: count },
      (_, i) => draft.saveDraft('org', 'room', String(i), store))])
    await draft.clearDrafts()
    assert.equal(await fresh().loadDraft('org', 'room', store), '')
  }
})
