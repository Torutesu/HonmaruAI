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
let pending: { key: string, edits: string[] } | undefined

// Leave potentially oversized drafts in their original order so a rejected
// edit cannot displace the last text that fit in SecureStore.
function canCombine(text: string) {
  if (!text || text.length > 2048) return false
  if (text.length * 3 <= 2048) return true
  try { return encodeURIComponent(text).replace(/%../g, 'x').length <= 2048 } catch { return false }
}

export function saveDraft(orgId: string, channel: string, text: string, store: Store = 'chat'): Promise<void> {
  const key = keyOf(orgId, channel, store)
  current.set(key, text)
  const combine = canCombine(text)
  if (combine && pending?.key === key) {
    pending.edits.push(text)
    return line
  }
  const batch = { key, edits: [text] }
  pending = combine ? batch : undefined
  line = line.then(() => {
    if (pending === batch) pending = undefined
    return write(key, batch.edits)
  })
  return line
}

async function write(key: string, edits: string[]): Promise<void> {
  const kept = await index()
  const latest = edits[edits.length - 1]
  if (latest) {
    // Spend only the queued saves' original opportunities. If the latest
    // write fails, let the remaining saves run in order, ending on latest.
    let readsLeft = edits.length - 1
    const saved = await SecureStore.setItemAsync(key, latest).then(() => true, () => false)
    if (readsLeft > 0) {
      if (saved) readsLeft--
      const stored = saved ? await SecureStore.getItemAsync(key).catch(() => undefined) : null
      if (stored !== latest) {
        for (let i = 1; i < edits.length; i++) {
          // A failed read may hide a successful write. Never roll it back.
          const value = stored === undefined ? latest : edits[i]
          await SecureStore.setItemAsync(key, value).catch(() => {})
        }
      }
    }
    if (!kept.includes(key)) {
      const value = JSON.stringify([...kept, key])
      for (let left = readsLeft; left >= 0; left--) {
        await SecureStore.setItemAsync(INDEX_KEY, value).catch(() => {})
        if (!left || (await index()).includes(key)) break
      }
    }
  } else {
    await SecureStore.deleteItemAsync(key).catch(() => {})
    if (kept.includes(key)) await SecureStore.setItemAsync(INDEX_KEY, JSON.stringify(kept.filter((k) => k !== key))).catch(() => {})
  }
}

/// Signing out: this account's words are not the next person's.
export function clearDrafts(): Promise<void> {
  current.clear()
  pending = undefined
  line = line.then(clearStoredDrafts)
  return line
}

async function clearStoredDrafts(): Promise<void> {
  for (const key of await index()) await SecureStore.deleteItemAsync(key).catch(() => {})
  await SecureStore.deleteItemAsync(INDEX_KEY).catch(() => {})
}
