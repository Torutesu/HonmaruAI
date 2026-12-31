// Drafts are stored in the keychain under separate keys. The index lets
// sign-out clear drafts from every conversation.

import * as SecureStore from 'expo-secure-store'

// Some Keychain implementations reject larger drafts. Keep the latest
// value in this session as well, including a clear following a send.
const current = new Map<string, string>()
// Only this serialized writer changes membership. A send or logout
// invalidates it before later saves can reuse the same key.
const registered = new Set<string>()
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

// Read links written by earlier builds, but keep new overflow out of the root.
const pageKey = (n: number, alternate = false) => `${INDEX_KEY}${alternate ? '-' : '.'}${n}`
// Older clients could write a chat item after the index reached its limit.
// Only those installations may recover account-qualified items outside it.
const STRICT = 'honmaru.drafts.indexed'
let separateMarker = false
const CLEANUP = 'honmaru.drafts.cleanup'
type Page = { id: string, keys: string[], next?: string, strict?: boolean }
let recovery: Promise<boolean> | undefined
let checkedCleanup = false
const legacyKeys = new Set<string>()
const isUnowned = (key: string) => key.startsWith('honmaru.draft.') && key.includes('_7c')

async function readPages(resume = true): Promise<Page[]> {
  const pages: Page[] = []
  let id = INDEX_KEY
  for (let n = 0; ; n++) {
    const stored = await SecureStore.getItemAsync(id)
    let entries: unknown
    try { entries = JSON.parse(stored ?? '[]') } catch { entries = null }
    const items = Array.isArray(entries) ? entries : []
    const keys = items.filter((key): key is string => typeof key === 'string'
      && (key.startsWith('honmaru.draft.') || key.startsWith('honmaru.earlier.'))
      && !/[^A-Za-z0-9._-]/.test(key))
    for (const key of keys) {
      if (isUnowned(key)) legacyKeys.add(key)
    }
    const next = [pageKey(n + 1), pageKey(n + 1, true)].find(candidate => items.includes(candidate))
    // Older clients may leave no index or [] after sending all listed chats.
    // Only an explicit logout marker or damaged index disables recovery.
    const damaged = stored !== null && !Array.isArray(entries)
    const strict = n === 0 && (damaged || items.includes(STRICT))
    pages.push({ id, keys, next, strict })
    if (!next) break
    id = next
  }
  if (resume && !checkedCleanup && !recovery) {
    recovery = SecureStore.getItemAsync(CLEANUP).then(async pending => {
      separateMarker = pending === STRICT
      if (!pending || separateMarker) return false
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
  if (separateMarker) pages[0].strict = true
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

// Independent of the page chain so a failed split cannot strand an edit.
// Only account-qualified items may use this directory. Text stays at its
// normal key so a later successful save cannot be shadowed by a stale copy.
const recoveryPage = (n: number) => `honmaru.drafts.recovery.${n}`
async function recoveryPages() {
  const pages: Page[] = []
  for (let n = 0; ; n++) {
    const id = recoveryPage(n)
    const raw = await SecureStore.getItemAsync(id)
    if (raw === null) return pages
    const keys: unknown = JSON.parse(raw)
    if (!Array.isArray(keys) || !keys.every(key => typeof key === 'string'
      && /^honmaru\.(draft|earlier)\._005b[A-Za-z0-9._-]+$/.test(key))) {
      throw new Error('Invalid draft recovery directory')
    }
    pages.push({ id, keys })
  }
}

async function recoveryKeys() {
  return (await recoveryPages()).flatMap(page => page.keys)
}

async function rememberRecovery(key: string) {
  const pages = await recoveryPages()
  if (pages.some(page => page.keys.includes(key))) return
  const room = pages.find(page => JSON.stringify([...page.keys, key]).length <= 2048)
  await verifiedWrite(room?.id ?? recoveryPage(pages.length), JSON.stringify([...(room?.keys ?? []), key]))
}

// Keep empty pages on send so later entries stay reachable. Remove pages
// from the end on logout for the same reason if cleanup is interrupted.
async function forgetRecovery(key?: string) {
  const pages = await recoveryPages()
  for (const page of pages.reverse()) {
    if (key) {
      if (page.keys.includes(key)) await storePage(page, page.keys.filter(item => item !== key))
    } else {
      await SecureStore.deleteItemAsync(page.id).catch(() => {})
      if (await SecureStore.getItemAsync(page.id)) await verifiedWrite(page.id, '[]')
    }
  }
  return pages.flatMap(page => page.keys)
}

async function index(): Promise<string[]> {
  return (await readPages()).flatMap(page => page.keys)
}

async function verifiedWrite(id: string, value: string, registration = false) {
  const attempt = async (last: boolean) => {
    await SecureStore.setItemAsync(id, value)
    const stored = await SecureStore.getItemAsync(id).catch(error => {
      // A completed registration can still accept the text if only its
      // read-back failed. Never publish an unverified child or assume logout.
      if (last && registration) return undefined
      throw error
    })
    if (stored !== undefined && stored !== value) throw new Error('Draft index write failed')
  }
  await attempt(false).catch(() => attempt(true))
}

async function storePage(page: Page, keys: string[], registration = false) {
  const items = [...keys]
  if (page.next) items.push(page.next)
  if (page.strict && !separateMarker) {
    if (JSON.stringify([...items, STRICT]).length <= 2048) items.push(STRICT)
    else {
      // Preserve the old client's full 2048 bytes. Commit the logout
      // marker elsewhere before removing it from the original array.
      await verifiedWrite(CLEANUP, STRICT)
      separateMarker = true
    }
  }
  return verifiedWrite(page.id, JSON.stringify(items), registration)
}

// The previous client can only clear keys listed directly in the root.
// Never evict one to add a page link. Existing linked pages remain readable.
async function addKey(pages: Page[], key: string) {
  const root = pages[0]
  const items = [...root.keys, key]
  if (root.next) items.push(root.next)
  if (JSON.stringify(items).length <= 2048) return storePage(root, [...root.keys, key], true)
  await rememberRecovery(key)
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
  let listedKey = false
  const readable = async () => {
    const pages = await readPages()
    listedKey = pages.some(page => page.keys.includes(key))
    if (listedKey || (!pages[0].strict && !store.length && ownedChat(channel))) return true
    listedKey = (await recoveryKeys()).includes(key)
    return listedKey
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
  if (listedKey) registered.add(key)
  if (!saved) return ''
  // An empty result can be saved back by the composer when it restores a draft.
  if (verified === null) throw new Error('Cannot read draft index')
  return verified ? saved : ''
}

let line: Promise<void> = Promise.resolve()
const pending = new Map<string, string[]>()
export function saveDraft(orgId: string, channel: string, text: string, ...store: Store): Promise<void> {
  const key = keyOf(orgId, channel, store)
  // The earlier composer can autosave its empty box after a failed restore.
  if (!text && unreadableEarlierDrafts.has(key)) return Promise.resolve()
  unreadableEarlierDrafts.delete(key)
  current.set(key, text)
  const edits = pending.get(key) ?? []
  if (!text) {
    // Sending closes the batch. Later edits cannot supersede this clear.
    edits.length = 0
    pending.delete(key)
  } else {
    pending.set(key, edits)
  }
  const position = edits.push(text)
  const signOut = cleanup
  // Keep main's ordered job per save. Skip a job only when an earlier
  // one has already taken responsibility for its text.
  line = line.then(async () => {
    if (!edits.length) return
    if (pending.get(key) === edits) pending.delete(key)
    if (!edits[0]) {
      edits.length = 0
      registered.delete(key)
      return write(key, [''], false)
    }
    if (signOut?.retry) {
      const retry = signOut.retry
      signOut.retry = undefined
      signOut.done = retry()
      await signOut.done
    }
    const accountChat = !store.length && ownedChat(channel)
    const indexed = registered.has(key) || await register(key, accountChat).catch(() => null)
    if (indexed === null) {
      // Leave later jobs in place. The final chat save can still update
      // the original item when directory reads are unavailable.
      if (position === edits.length && accountChat) await write(key, edits, true)
      return
    }
    registered.add(key)
    return write(key, edits.splice(0), indexed)
  }).catch(() => {})
  return line
}

async function register(key: string, accountChat: boolean) {
  let indexed = false
  try {
    const pages = await readPages()
    indexed = pages.some(page => page.keys.includes(key))
    if (!indexed) {
      if (pages[0].strict) {
        const readOld = () => SecureStore.getItemAsync(key)
        if (await readOld().catch(readOld) && !(await recoveryKeys()).includes(key)) {
          await verifiedWrite(key, '')
        }
      }
      await addKey(pages, key)
    }
  } catch (error) {
    if (!accountChat && !key.startsWith('honmaru.earlier.')) throw error
    if (!checkedCleanup && await SecureStore.getItemAsync(CLEANUP) === 'pending') throw error
    // Make the key discoverable before writing any text.
    await rememberRecovery(key)
  }
  return indexed
}

async function write(key: string, edits: string[], indexed: boolean): Promise<void> {
  if (edits[0]) {
    // Usually one write. If the newest text exceeds the native limit,
    // walk back to the latest accepted edit without changing the live box.
    for (let i = edits.length - 1; i >= 0; i--) {
      const text = edits[i]
      // Keep the newest queued edit pending until a rejection or silent
      // drop is confirmed twice. Never replace an uncertain read with older text.
      const persist = async () => {
        try {
          await SecureStore.setItemAsync(key, text)
        } catch {
          return false
        }
        if (indexed && i === 0) return true
        const readBack = () => SecureStore.getItemAsync(key)
        return await readBack().catch(readBack) === text
      }
      const newestQueued = i > 0 && i === edits.length - 1
      if (!await persist() && (!newestQueued || !await persist())) continue
      return
    }
  } else {
    // A sent draft should stay hidden if its item deletion stalls or fails.
    const pages = await readPages().catch(() => null)
    const page = pages?.find(p => p.keys.includes(key))
    const forgotten = await forgetRecovery(key).then(() => true, () => false)
    if (!forgotten || (pages && !pages[0].strict)) {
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
  const clear = () => {
    registered.clear()
    return clearStoredDrafts(knownKeys).catch(() => false)
  }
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
  const recovered = await forgetRecovery().catch(() => null)
  const keys = new Set([...knownKeys, ...(recovered ?? []), ...pages.flatMap(page => page.keys)])
  if (!recovered) {
    // Keep the index for resumed cleanup, but don't leave known text
    // readable by an older client while the overflow directory is locked.
    await verifiedWrite(CLEANUP, 'pending').catch(() => {})
    for (const key of keys) await deleteDraft(key, false).catch(() => {})
    return false
  }
  const revoked = await revokeIndex().catch(() => false)
  if (revoked) {
    separateMarker = false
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
  // Keep a durable logout boundary even for old items we cannot enumerate.
  await verifiedWrite(INDEX_KEY, JSON.stringify([STRICT]))
  return true
}
