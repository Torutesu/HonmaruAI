// Drafts are stored in the keychain under separate keys. The index lets
// sign-out clear drafts from every conversation.

import * as SecureStore from 'expo-secure-store'

// Some Keychain implementations reject larger drafts. Keep the latest
// value in this session as well, including a clear following a send.
const current = new Map<string, string>()
const unreadableEarlierDrafts = new Set<string>()
const INDEX_KEY = 'honmaru.drafts'
// Chat boxes already include the user ID. Old v2 keys have no owner,
// so keep them indexed for logout only. Never adopt them into an account.
type Store = [] | ['v2', userId: string]
function keyOf(orgId: string, channel: string, store: Store) {
  const earlier = store[0] === 'v2'
  if (earlier && !store[1]) throw new Error('Missing draft owner')
  const parts = earlier ? [store[1], orgId, channel] : [orgId, channel]
  const prefix = earlier ? 'honmaru.earlier.' : 'honmaru.draft.'
  return prefix + JSON.stringify(parts).replace(/[^A-Za-z0-9.-]/g, (c) => `_${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

// Keep the original array format and reserve space for a link to the
// next page. All keys are ASCII, so encoded length is also byte length.
const pageKey = (n: number) => n === 0 ? INDEX_KEY : `${INDEX_KEY}.${n}`
// Older clients could write a chat item after the index reached its limit.
// Only those installations may recover account-qualified items outside it.
const STRICT = 'honmaru.drafts.indexed'
const OVERFLOW = 'honmaru.drafts.overflow'
const CLEANUP = 'honmaru.drafts.cleanup'
type Page = { id: string, keys: string[], next?: string, strict?: boolean }
let recovery: Promise<boolean> | undefined
let checkedCleanup = false
const legacyKeys = new Set<string>()

async function readPages(resume = true): Promise<Page[]> {
  const pages: Page[] = []
  for (let n = 0; ; n++) {
    const id = pageKey(n)
    const stored = await SecureStore.getItemAsync(id)
    let entries: unknown
    try { entries = JSON.parse(stored ?? '[]') } catch { entries = [] }
    const items = Array.isArray(entries) ? entries : []
    const keys = items.filter((key): key is string => typeof key === 'string'
      && (key.startsWith('honmaru.draft.') || key.startsWith('honmaru.earlier.'))
      && !/[^A-Za-z0-9._-]/.test(key))
    for (const key of keys) {
      if (key.startsWith('honmaru.draft.') && key.includes('_7c')) legacyKeys.add(key)
    }
    const next = items.includes(pageKey(n + 1)) ? pageKey(n + 1) : undefined
    const empty = !keys.length && !next && !items.includes(OVERFLOW)
    const strict = n === 0 && (empty || items.includes(STRICT))
    pages.push({ id, keys, next, strict })
    if (!next) break
  }
  if (resume && !checkedCleanup && !recovery) {
    recovery = SecureStore.getItemAsync(CLEANUP).then(async pending => {
      if (!pending) return false
      if (!await clearStoredDrafts([])) throw new Error('Draft cleanup pending')
      return true
    })
  }
  if (resume && recovery) {
    const attempt = recovery
    try {
      const cleared = await attempt
      checkedCleanup = true
      if (cleared) return readPages(false)
    } finally {
      if (recovery === attempt) recovery = undefined
    }
  }
  return pages
}

function ownedChat(box: string) {
  try {
    const parts: unknown = JSON.parse(box)
    return Array.isArray(parts) && parts.length === 3 && typeof parts[0] === 'string' && !!parts[0]
      && typeof parts[1] === 'string' && (parts[2] === null || typeof parts[2] === 'string')
  } catch {
    return false
  }
}

async function index(): Promise<string[]> {
  return (await readPages()).flatMap(page => page.keys)
}

async function verifiedWrite(id: string, value: string) {
  const attempt = async () => {
    await SecureStore.setItemAsync(id, value)
    if (await SecureStore.getItemAsync(id) !== value) throw new Error('Draft index write failed')
  }
  await attempt().catch(attempt)
}

function storePage(page: Page, keys: string[]) {
  const items = [...keys]
  if (page.strict) items.push(STRICT)
  if (page.next) items.push(page.next)
  // Sending the last indexed chat must not disable old overflow recovery.
  // Logout still revokes recovery by deleting the root or writing [].
  if (page.id === INDEX_KEY && !items.length) items.push(OVERFLOW)
  return verifiedWrite(page.id, JSON.stringify(items))
}

async function addKey(pages: Page[], key: string) {
  const room = pages.slice().reverse().find(page => JSON.stringify([...page.keys, key]).length <= 1980)
  if (room) return storePage(room, [...room.keys, key])

  // Old roots can be too full even for a link. Copy the overflow first,
  // then switch the parent in one write, leaving the original intact on failure.
  const last = pages[pages.length - 1]
  const next = pageKey(pages.length)
  const kept = [...last.keys]
  const overflow = [key]
  while (kept.length && JSON.stringify(kept).length > 1980) overflow.push(kept.pop()!)
  if (JSON.stringify(overflow).length > 2048) {
    const tail = pageKey(pages.length + 1)
    await storePage({ id: tail, keys: overflow.slice(1) }, overflow.slice(1))
    await storePage({ id: next, keys: [key], next: tail }, [key])
  } else {
    await storePage({ id: next, keys: overflow }, overflow)
  }
  await storePage({ ...last, next }, kept)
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
  const readable = async () => {
    const pages = await readPages()
    return pages.some(page => page.keys.includes(key))
      || (!pages[0].strict && !store.length && ownedChat(channel))
  }
  const [listed, item] = await Promise.all([readable().catch(() => null), readItem()])
  const needsRestore = () => signOut === cleanup && !current.has(key)
  const retryItem = item === undefined && listed !== false
  const saved = retryItem && needsRestore() ? await readItem() : item
  const verified = listed === null && saved && needsRestore()
    ? await readable().catch(() => null)
    : listed
  if (signOut !== cleanup) return ''
  const latest = current.get(key)
  if (latest !== undefined) return latest
  if (store[0] === 'v2') {
    if (verified === null || (saved === undefined && retryItem)) unreadableEarlierDrafts.add(key)
    else unreadableEarlierDrafts.delete(key)
  }
  if (!saved) return ''
  // An empty result can be saved back by the composer when it restores a draft.
  if (verified === null) throw new Error('Cannot read draft index')
  return verified ? saved : ''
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
    const pages = await readPages().catch(() => readPages())
    const indexed = pages.some(page => page.keys.includes(key))
    // An old item may predate index membership. Never delete its text
    // because registering the key failed.
    if (!indexed && !pages[0].strict) {
      await addKey(pages, key)
    }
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
      if (!indexed || i > 0) {
        const readBack = () => SecureStore.getItemAsync(key)
        if (await readBack().catch(readBack) !== text) continue
      }
      if (!indexed && pages[0].strict) {
        await addKey(pages, key)
          .catch(() => SecureStore.deleteItemAsync(key))
      }
      return
    }
  } else {
    // A sent draft should stay hidden if its item deletion stalls or fails.
    const pages = await readPages().catch(() => null)
    const page = pages?.find(p => p.keys.includes(key))
    if (pages && !pages[0].strict) {
      await SecureStore.setItemAsync(key, '').catch(() => {})
    }
    if (pages && !page) {
      await deleteDraft(key, true)
      return
    }
    if (page) {
      await storePage(page, page.keys.filter(k => k !== key)).catch(() => {})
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
  const pages = await readPages(false).catch(() => readPages(false)).catch(() => null)
  checkedCleanup = false
  // Rollback clients ignore the index. Blank every known legacy item
  // before waiting on any deletion, keeping its lookup until verified.
  if (!pages || legacyKeys.size) {
    await verifiedWrite(CLEANUP, 'pending').catch(() => {})
    await Promise.all([...legacyKeys].map(key => SecureStore.setItemAsync(key, '').catch(() => {})))
    for (const key of legacyKeys) {
      await deleteDraft(key, false).catch(() => {})
      if (!await SecureStore.getItemAsync(key).catch(() => 'unknown')) legacyKeys.delete(key)
    }
    if (!pages || legacyKeys.size) return false
  }
  const keys = new Set([...knownKeys, ...pages.flatMap(page => page.keys)])
  const revoked = await revokeIndex().catch(() => false)
  if (revoked) {
    await SecureStore.deleteItemAsync(CLEANUP).catch(() => {})
    if (await SecureStore.getItemAsync(CLEANUP)) await verifiedWrite(CLEANUP, '')
    checkedCleanup = true
  }
  for (const key of keys) await deleteDraft(key, revoked).catch(() => {})
  if (revoked) {
    for (const page of pages.slice(1)) await SecureStore.deleteItemAsync(page.id).catch(() => {})
  }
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
  await verifiedWrite(INDEX_KEY, '[]')
  const stored = await SecureStore.getItemAsync(INDEX_KEY)
  return stored === null || stored === '[]'
}
