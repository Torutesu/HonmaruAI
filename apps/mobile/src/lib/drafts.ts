// What is half-written in a conversation, kept on the phone until it is
// sent — leaving the screen, or the app, loses nothing. Kept in the
// keychain (the one store this app has), each under its own key, with an
// index of them so signing out can take every one away.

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
  try { return JSON.parse((await SecureStore.getItemAsync(INDEX_KEY)) || '[]') } catch { return [] }
}

export async function loadDraft(orgId: string, channel: string, store: Store = 'chat'): Promise<string> {
  const key = keyOf(orgId, channel, store)
  if (current.has(key)) return current.get(key)!
  // A draft the keychain cannot read (a locked device, a damaged item) is
  // no draft: it must never turn into an error for what the person did.
  const saved = await SecureStore.getItemAsync(key).catch(() => null)
  return current.get(key) ?? saved ?? ''
}

// One write after another, in the order they were asked for: the last
// words typed are the ones kept.
let line: Promise<void> = Promise.resolve()
type Burst = { key: string, indexed: boolean }
let pending: Burst | undefined
let cleanups = 0

export function saveDraft(orgId: string, channel: string, text: string, store: Store = 'chat'): Promise<void> {
  const key = keyOf(orgId, channel, store)
  current.set(key, text)
  // Share only a confirmed index entry among consecutive waiting saves.
  // Cleanup can remove that entry independently of the write queue.
  if (!text || cleanups) pending = undefined
  else if (pending?.key !== key) pending = { key, indexed: false }
  const burst = pending
  line = line.then(() => {
    if (pending === burst) pending = undefined
    return write(key, text, burst)
  })
  return line
}

async function write(key: string, text: string, burst?: Burst): Promise<void> {
  if (burst?.indexed) return SecureStore.setItemAsync(key, text).catch(() => {})
  const kept = await index()
  if (text) {
    await SecureStore.setItemAsync(key, text).catch(() => {})
    // A registration write can silently fail. Only trust a subsequent read.
    if (!kept.includes(key)) await SecureStore.setItemAsync(INDEX_KEY, JSON.stringify([...kept, key])).catch(() => {})
    else if (burst) burst.indexed = true
  } else {
    await SecureStore.deleteItemAsync(key).catch(() => {})
    if (kept.includes(key)) await SecureStore.setItemAsync(INDEX_KEY, JSON.stringify(kept.filter((k) => k !== key))).catch(() => {})
  }
}

/// Signing out: this account's words are not the next person's.
export async function clearDrafts(): Promise<void> {
  current.clear()
  pending = undefined
  cleanups++
  try {
    await line
    for (const key of await index()) await SecureStore.deleteItemAsync(key).catch(() => {})
    await SecureStore.deleteItemAsync(INDEX_KEY).catch(() => {})
  } finally {
    cleanups--
  }
}
