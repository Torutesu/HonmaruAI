// Drafts are stored in the keychain under separate keys. The index lets
// sign-out clear drafts from every conversation.

import * as SecureStore from 'expo-secure-store'

// Some Keychain implementations reject larger drafts. Keep the latest
// value in this session as well, including a clear following a send.
const current = new Map<string, string>()
const INDEX_KEY = 'honmaru.drafts'
// The keychain takes letters, digits and . - _ in a key.
const previousKey = (orgId: string, channel: string) => `honmaru.draft.${`${orgId}|${channel}`.replace(/[^A-Za-z0-9._-]/g, (c) => `_${c.charCodeAt(0).toString(16)}`)}`
type Store = 'chat' | 'v2'
const keyOf = (orgId: string, channel: string, store: Store) => store === 'v2' ? previousKey(orgId, channel) : `honmaru.draft.${JSON.stringify([orgId, channel]).replace(/[^A-Za-z0-9.-]/g, (c) => `_${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}`

async function index(): Promise<string[]> {
  const keys: unknown = JSON.parse((await SecureStore.getItemAsync(INDEX_KEY)) ?? '[]')
  if (!Array.isArray(keys) || !keys.every((key) => typeof key === 'string')) {
    throw new Error('Invalid draft index')
  }
  return keys
}

let cleanup: Promise<boolean> | undefined
export async function loadDraft(orgId: string, channel: string, store: Store = 'chat'): Promise<string> {
  const key = keyOf(orgId, channel, store)
  if (current.has(key)) return current.get(key)!
  const signOut = cleanup
  if (signOut) {
    const cleared = await signOut
    if (signOut !== cleanup) return ''
    const latest = current.get(key)
    if (latest !== undefined) return latest
    if (!cleared) return ''
  }
  // A draft the keychain cannot read (a locked device, a damaged item) is
  // no draft: it must never turn into an error for what the person did.
  const saved = await SecureStore.getItemAsync(key).catch(() => null)
  if (signOut !== cleanup) return ''
  return current.get(key) ?? saved ?? ''
}

let line: Promise<void> = Promise.resolve()
type Snapshot = { text: string, done: Promise<void> }
const pending = new Map<string, Snapshot>()
export function saveDraft(orgId: string, channel: string, text: string, store: Store = 'chat'): Promise<void> {
  const key = keyOf(orgId, channel, store)
  current.set(key, text)
  const waiting = pending.get(key)
  if (waiting) {
    waiting.text = text
    // A later edit must not undo a queued clear if that edit fails to save.
    if (!text) pending.delete(key)
    return waiting.done
  }
  const entry: Snapshot = {
    text,
    done: line.then(() => {
      if (pending.get(key) === entry) pending.delete(key)
      return write(key, entry.text)
    }).catch(() => {}),
  }
  if (text) pending.set(key, entry)
  line = entry.done
  return line
}

async function write(key: string, text: string): Promise<void> {
  if (text) {
    const kept = await index()
    // Track the item first so sign-out can still find it if a write fails.
    if (!kept.includes(key)) await SecureStore.setItemAsync(INDEX_KEY, JSON.stringify([...kept, key]))
    await SecureStore.setItemAsync(key, text)
  } else {
    await SecureStore.deleteItemAsync(key)
    const kept = await index()
    if (kept.includes(key)) await SecureStore.setItemAsync(INDEX_KEY, JSON.stringify(kept.filter((k) => k !== key)))
  }
}

/// Signing out: this account's words are not the next person's.
export function clearDrafts(): Promise<void> {
  current.clear()
  pending.clear()
  cleanup = line.then(async () => {
    let cleared = true
    for (const key of await index()) {
      await SecureStore.deleteItemAsync(key).catch(() => { cleared = false })
    }
    // Keep the index if deletion fails so the next cleanup can retry.
    if (cleared) await SecureStore.deleteItemAsync(INDEX_KEY)
    return cleared
  }).catch(() => false)
  line = cleanup.then(() => {})
  return line
}
