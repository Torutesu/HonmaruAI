// Drafts are stored in the keychain under separate keys. The index lets
// sign-out clear drafts from every conversation.

import * as SecureStore from 'expo-secure-store'

// Some Keychain implementations reject larger drafts. Keep the latest
// value in this session as well, including a clear following a send.
const current = new Map<string, string>()
const unreadableEarlierDrafts = new Set<string>()
const INDEX_KEY = 'honmaru.drafts'
// Chat boxes already include the user ID. Old v2 keys have no owner,
// so leave them in storage and never adopt them into an account.
type Store = [] | ['v2', userId: string]
function keyOf(orgId: string, channel: string, store: Store) {
  const earlier = store[0] === 'v2'
  if (earlier && !store[1]) throw new Error('Missing draft owner')
  const parts = earlier ? [store[1], orgId, channel] : [orgId, channel]
  const prefix = earlier ? 'honmaru.earlier.' : 'honmaru.draft.'
  return prefix + JSON.stringify(parts).replace(/[^A-Za-z0-9.-]/g, (c) => `_${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

async function index(): Promise<string[]> {
  // A failed read may be temporary. Keep the existing index in that case.
  const stored = await SecureStore.getItemAsync(INDEX_KEY)
  try {
    const keys: unknown = JSON.parse(stored ?? '[]')
    return Array.isArray(keys)
      ? keys.filter((key): key is string => typeof key === 'string'
        && (key.startsWith('honmaru.draft._005b_0022') || key.startsWith('honmaru.earlier.')) && !/[^A-Za-z0-9._-]/.test(key))
      : []
  } catch {
    return []
  }
}

type DraftCleanup = { done: Promise<boolean>, retry?: () => Promise<boolean> }
let cleanup: DraftCleanup | undefined
export async function loadDraft(orgId: string, channel: string, ...store: Store): Promise<string> {
  const key = keyOf(orgId, channel, store)
  if (current.has(key)) return current.get(key)!
  const signOut = cleanup
  if (signOut) {
    const cleared = await signOut.done
    if (signOut !== cleanup) return ''
    const latest = current.get(key)
    if (latest !== undefined) return latest
    if (!cleared) return ''
  }
  // A damaged index can leave items from an earlier account behind.
  const readItem = () => SecureStore.getItemAsync(key).catch(() => undefined)
  const [keys, item] = await Promise.all([index().catch(() => null), readItem()])
  const needsRestore = () => signOut === cleanup && !current.has(key)
  const retryItem = item === undefined && (keys === null || keys.includes(key))
  const saved = retryItem && needsRestore() ? await readItem() : item
  const verifiedKeys = keys === null && saved && needsRestore()
    ? await index().catch(() => null)
    : keys
  if (signOut !== cleanup) return ''
  const latest = current.get(key)
  if (latest !== undefined) return latest
  if (store[0] === 'v2') {
    if (saved === undefined && retryItem) unreadableEarlierDrafts.add(key)
    else unreadableEarlierDrafts.delete(key)
  }
  if (!saved) return ''
  // An empty result can be saved back by the composer when it restores a draft.
  if (verifiedKeys === null) throw new Error('Cannot read draft index')
  return verifiedKeys.includes(key) ? saved : ''
}

let line: Promise<void> = Promise.resolve()
type Snapshot = { edits: string[], done: Promise<void> }
const pending = new Map<string, Snapshot>()
export function saveDraft(orgId: string, channel: string, text: string, ...store: Store): Promise<void> {
  const key = keyOf(orgId, channel, store)
  // The earlier composer can autosave its empty box after a failed restore.
  if (!text && unreadableEarlierDrafts.has(key)) return Promise.resolve()
  unreadableEarlierDrafts.delete(key)
  current.set(key, text)
  const waiting = pending.get(key)
  if (waiting) {
    if (!text) waiting.edits.length = 0
    waiting.edits.push(text)
    // A later edit must not undo a queued clear if that edit fails to save.
    if (!text) pending.delete(key)
    return waiting.done
  }
  const signOut = cleanup
  const entry: Snapshot = {
    edits: [text],
    done: line.then(async () => {
      if (pending.get(key) === entry) pending.delete(key)
      // Retry before persisting new text. A later retry could erase that text.
      if (entry.edits[0] && signOut?.retry) {
        const retry = signOut.retry
        signOut.retry = undefined
        signOut.done = retry()
        await signOut.done
      }
      return write(key, entry.edits)
    }).catch(() => {}),
  }
  if (text) pending.set(key, entry)
  line = entry.done
  return line
}

async function write(key: string, edits: string[]): Promise<void> {
  if (edits[0]) {
    const kept = await index()
    const indexed = kept.includes(key)
    // Usually one write. If the newest text exceeds the native limit,
    // walk back to the latest accepted edit without changing the live box.
    for (let i = edits.length - 1; i >= 0; i--) {
      const text = edits[i]
      try {
        await SecureStore.setItemAsync(key, text)
      } catch {
        continue
      }
      // A silent drop also needs fallback. A failed verification read
      // must not overwrite a potentially successful write with older text.
      if ((!indexed || i > 0) && await SecureStore.getItemAsync(key) !== text) continue
      if (!indexed) {
        await SecureStore.setItemAsync(INDEX_KEY, JSON.stringify([...kept, key]))
          .catch(() => SecureStore.deleteItemAsync(key))
      }
      return
    }
  } else {
    // A sent draft should stay hidden if its item deletion stalls or fails.
    const kept = await index().catch(() => null)
    if (kept && !kept.includes(key)) {
      await deleteDraft(key, true)
      return
    }
    if (kept) {
      await SecureStore.setItemAsync(INDEX_KEY, JSON.stringify(kept.filter((k) => k !== key))).catch(() => {})
    }
    // Verify the index alongside deletion because either write may be dropped.
    await deleteDraft(key, index().then((keys) => !keys.includes(key)).catch(() => false))
  }
}

/// Signing out: this account's words are not the next person's.
export function clearDrafts(): Promise<void> {
  const knownKeys = [...current.keys()]
  current.clear()
  unreadableEarlierDrafts.clear()
  pending.clear()
  const clear = () => clearStoredDrafts(knownKeys).catch(() => false)
  const signOut: DraftCleanup = {
    done: line.then(async () => {
      const revoked = await clear()
      if (!revoked) signOut.retry = clear
      return revoked
    }),
  }
  cleanup = signOut
  line = signOut.done.then(() => {})
  return line
}

async function clearStoredDrafts(knownKeys: string[]): Promise<boolean> {
  const keys = await index().catch(() => knownKeys)
  // Revoke access before deleting items so a restart cannot restore leftovers.
  const revoked = await revokeIndex().catch(() => false)
  for (const key of keys) await deleteDraft(key, revoked).catch(() => {})
  return revoked
}

async function deleteDraft(key: string, revoked: boolean | Promise<boolean>): Promise<void> {
  const [hidden] = await Promise.all([revoked, SecureStore.deleteItemAsync(key).catch(() => {})])
  if (hidden) return

  // If both routes failed, overwrite any surviving text under the item key.
  const remaining = await SecureStore.getItemAsync(key).catch(() => undefined)
  if (remaining !== null && remaining !== '') await SecureStore.setItemAsync(key, '')
}

async function revokeIndex(): Promise<boolean> {
  await SecureStore.deleteItemAsync(INDEX_KEY).catch(() => {})
  if (await SecureStore.getItemAsync(INDEX_KEY).catch(() => undefined) === null) return true

  // SecureStore can report success even when a native deletion was dropped.
  await SecureStore.setItemAsync(INDEX_KEY, '[]')
  const stored = await SecureStore.getItemAsync(INDEX_KEY)
  return stored === null || stored === '[]'
}
