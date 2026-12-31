// The service worker: the app shell kept for offline, and a push turned into
// something on the screen.
//
// Keep a complete app shell so the app can open on a train and the outbox
// holds what you decide until it can send. Cards themselves are not cached
// here: the relay's snapshot is the truth, and the client keeps its own copy
// of the last one.
//
// The push payload arrives already decrypted by the browser and already
// written in this person's language by the Worker — there is nothing to
// translate here, and nothing to fetch. Show it, and when it is tapped,
// bring the feed to the front on the card it names.

const SHELL = 'honmaru-shell-v3'
// The Worker's push key, kept by the page (utils/push.ts) for this worker to
// subscribe again with when the browser drops a subscription and says
// nothing about the old one (Firefox for Android does).
const PUSH_KEY_CACHE = 'honmaru-push'
const PUSH_KEY = '/push-key'
const PRECACHE = ['/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/badge-96.png']
const SIGN_IN_DOCUMENT = '/__honmaru_sign_in_document__'
const VERIFIED_INDEX = '/__honmaru_verified_index__'
const APP_DOCUMENT = '/__honmaru_cached_document__'
// Vite substitutes the final public document, never a room response.
const PUBLIC_INDEX = '__PUBLIC_INDEX_HTML__'
const DOCUMENT_GRACE_MS = 180

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL)
      .then(cache => Promise.allSettled([cache.addAll(PRECACHE), seedFreshInstallation(cache)]))
      .catch(() => {}).then(() => self.skipWaiting())
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== PUSH_KEY_CACHE).map((k) => caches.delete(k))))
      .then(() => caches.open(SHELL).then(rememberLegacyIndex).catch(() => {}))
      .then(() => self.clients.claim())
  )
})

/// Whether a page is the app itself (index.html, which every app address is
/// served as): the one document with the root React mounts into.
function isAppShell(html) {
  return /<div id="root"><\/div>/.test(html)
}

// Pages may return its HTML fallback for a removed chunk with HTTP 200.
// Never retain or replay that document as executable JS/CSS.
function validAssetResponse(url, response) {
  if (!response || !response.ok || response.redirected) return false
  const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
  const built = url.pathname.startsWith('/assets/') || /^\/startup-v\d+\./.test(url.pathname)
  if (built && /\.(?:js|mjs)$/.test(url.pathname)) return ['text/javascript', 'application/javascript', 'application/ecmascript', 'text/ecmascript'].includes(mime)
  if (built && url.pathname.endsWith('.css')) return mime === 'text/css'
  return true
}

function isAppAddress(url) {
  return !url.href.split('#', 1)[0].includes('?') && (url.pathname === '/' || url.pathname === '/index.html')
}

function hasSessionHeaders(req) {
  return req.headers.has('authorization') || req.headers.has('x-session-token')
}

function publicHtml(response) {
  return response.status === 200 && /^text\/html(?:;|$)/i.test(response.headers.get('content-type') || '')
    && publicCachePolicy(response.headers)
}

function publicCachePolicy(headers) {
  return !/\b(?:private|no-store)\b/i.test(headers.get('cache-control') || '')
    && !(headers.get('vary') || '').split(',').some(field => field.trim() && field.trim().toLowerCase() !== 'accept-encoding')
}

function canSaveDocument(response) {
  return !response.redirected && publicHtml(response)
}

// Vite lists the entry, its static imports and its CSS in the built document.
// The standalone startup panel also has a versioned script and stylesheet.
async function shellAssets(document, legacyIndex = false) {
  if (!document?.url || !publicHtml(document)) return null
  if (document.redirected && !legacyIndex) return null
  const url = new URL(document.url)
  if (url.origin !== self.location.origin || !isAppAddress(url)) return null
  return parseShellAssets(await document.clone().text())
}

function parseShellAssets(html) {
  if (!isAppShell(html)) return null
  const assets = new Set()
  let hasEntry = false
  for (const [, tag, attributes] of html.matchAll(/<(script|link)\b([^>]*)>/g)) {
    if (tag === 'link' && !/\srel="(?:stylesheet|modulepreload)"/.test(attributes)) continue
    const path = attributes.match(tag === 'script' ? /\ssrc="([^"]+)"/ : /\shref="([^"]+)"/)?.[1]
    if (tag === 'script' && !path && !/\ssrc\s*=/.test(attributes)) continue
    if (!/^\/(?:assets\/[\w.-]+-[\w-]+|startup-v\d+)\.(?:js|mjs|css)$/.test(path || '')) return null
    // Vite can rename its entry when a build adds another HTML input.
    if (tag === 'script' && /\stype="module"/.test(attributes) && /^\/assets\/.*\.m?js$/.test(path)) hasEntry = true
    assets.add(path)
  }
  // Inert build metadata keeps the signed-out page from preloading the workspace.
  const deferred = html.match(/<meta name="offline-workspace" content="([^"]+)"/)?.[1].split(' ') || []
  if (deferred.some(path => !/^\/assets\/[\w.-]+-[\w-]+\.(?:js|mjs|css)$/.test(path))) return null
  const recovery = html.match(/<meta name="offline-recovery" content="([a-f0-9]{64})"/)?.[1]
  return hasEntry ? { startup: [...assets], deferred, recovery } : null
}

function isShellAsset(path, response) {
  return response?.status === 200 && validAssetResponse(new URL(path, self.location.origin), response)
}

async function missingShellAssets(cache, assets) {
  const missing = await Promise.all(assets.map(async path => isShellAsset(path, await cache.match(path)) ? null : path))
  return missing.filter(Boolean)
}

async function fillShellAssets(cache, missing, signal, requestOptions = { cache: 'reload' }) {
  const fetched = await Promise.allSettled(missing.map(async path => {
    const asset = await fetch(new Request(new URL(path, self.location.origin), { ...requestOptions, signal }))
    if (!isShellAsset(path, asset)) throw new Error('Shell asset unavailable')
    await cache.put(path, asset)
  }))
  return fetched.every(asset => asset.status === 'fulfilled')
}

// A legacy worker could overwrite / before the new worker installed.
// Recover only files named by this release, from its build-pinned archive.
async function recoverWorkspace(cache, assets, signal) {
  const missing = await missingShellAssets(cache, assets.deferred)
  if (!missing.length) return
  const url = new URL('/assets/offline-' + assets.recovery + '.json', self.location.origin)
  const response = await fetch(new Request(url, {
    credentials: 'omit', redirect: 'error', referrer: '', signal,
  }))
  if (response.status !== 200 || response.redirected || !publicCachePolicy(response.headers)) return
  const bytes = await response.arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  if (hash !== assets.recovery || signal.aborted) return
  const files = JSON.parse(new TextDecoder().decode(bytes))
  await Promise.all(missing.map(async path => {
    if (typeof files[path] !== 'string') return
    const type = path.endsWith('.css') ? 'text/css' : 'text/javascript'
    await cache.put(path, new Response(files[path], { headers: { 'content-type': type } }))
  }))
}

async function indexDigest(html) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(html))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function completeIndex(cache, html) {
  const assets = parseShellAssets(html)
  return assets && !(await missingShellAssets(cache, [...assets.startup, ...assets.deferred])).length
}

// Verify during activation, while we still know this build's public HTML.
// A later worker may arrive before the first offline navigation. Never
// save the legacy room response itself, its URL or arbitrary headers.
async function rememberLegacyIndex(cache, document) {
  const legacy = document || await cache.match('/')
  if (legacy?.type !== 'basic' || !canSaveDocument(legacy)
      || !legacy.url.startsWith(self.location.origin + '/c/')
      || await legacy.clone().text() !== PUBLIC_INDEX || !await completeIndex(cache, PUBLIC_INDEX)) return null
  const headers = new Headers({ 'content-type': 'text/html; charset=utf-8',
    'x-honmaru-index-sha256': await indexDigest(PUBLIC_INDEX) })
  for (const name of ['content-security-policy', 'referrer-policy', 'permissions-policy', 'x-frame-options']) {
    if (legacy.headers.has(name)) headers.set(name, legacy.headers.get(name))
  }
  const copy = new Response(PUBLIC_INDEX, { headers })
  await cache.put(VERIFIED_INDEX, copy.clone()).catch(() => {})
  return copy
}

async function verifiedIndex(cache) {
  const saved = await cache.match(VERIFIED_INDEX)
  if (saved?.type !== 'default' || saved.url || !canSaveDocument(saved)) return null
  const html = await saved.clone().text()
  if (saved.headers.get('x-honmaru-index-sha256') !== await indexDigest(html)) return null
  return await completeIndex(cache, html) ? saved : null
}

async function cachedAppDocument(cache, repairSignal, allowLegacyIndex = false, workspaceOnly = false) {
  // Older workers kept the document at its public address. Check those
  // entries too, so an upgrade can use a shell already on disk.
  for (const key of [APP_DOCUMENT, '/', '/index.html', SIGN_IN_DOCUMENT]) {
    if (workspaceOnly && key === SIGN_IN_DOCUMENT) continue
    const document = await cache.match(key)
    // The original addAll followed /index.html to the public root. During
    // upgrade that copy can be the only remaining complete workspace. Only
    // recover it offline, never in the warm race or from a live redirect.
    const legacyIndex = allowLegacyIndex && key === '/index.html' && document?.type === 'basic'
      && (document.url === self.location.origin + '/' ||
          (!document.redirected && document.url === self.location.origin + '/index.html'))
    if (allowLegacyIndex && key === '/') {
      const recovered = await rememberLegacyIndex(cache, document)
      if (recovered) return recovered
    }
    const assets = await shellAssets(document, legacyIndex)
    if (!assets) continue
    const required = key === SIGN_IN_DOCUMENT ? assets.startup : [...assets.startup, ...assets.deferred]
    const missing = await missingShellAssets(cache, required)
    if (legacyIndex) {
      // A navigation cannot replay a response with a redirect chain.
      if (!missing.length) return new Response(document.body, { headers: document.headers })
      if (document.redirected) continue
    }
    if (!missing.length || (repairSignal && await fillShellAssets(cache, missing, repairSignal))) return document
  }
  return allowLegacyIndex ? verifiedIndex(cache) : null
}

let nextNavigation = 0
let latestOriginResponse = 0
let publishedShellVersion = 0
let shellWrite = Promise.resolve()

async function refreshShell(cache, document, assets, version, signal, assetOptions, workspaceLoaded = false) {
  if (!assets || version < latestOriginResponse) return
  const required = workspaceLoaded ? [...assets.startup, ...assets.deferred] : assets.startup
  const missing = await missingShellAssets(cache, required)
  if (missing.length && !await fillShellAssets(cache, missing, signal, assetOptions)) return
  // Only migrate when no working workspace remains. Fresh signed-out
  // browsers must never download the deferred graph on installation.
  if (version === 0 && self.registration.active && assets.recovery && assets.deferred.length
      && !await cachedAppDocument(cache, undefined, true, true)) {
    await recoverWorkspace(cache, assets, signal).catch(() => {})
  }
  // Publish only after every startup file is present. A slow request in
  // another tab must not overwrite a document we fetched more recently.
  const write = shellWrite.then(async () => {
    if (signal.aborted || version !== latestOriginResponse) return
    const missing = await missingShellAssets(cache, assets.startup)
    const pending = await missingShellAssets(cache, assets.deferred)
    if (!missing.length && !signal.aborted && version === latestOriginResponse) {
      // Keep the last complete workspace first in the offline lookup order.
      await cache.put(pending.length ? SIGN_IN_DOCUMENT : APP_DOCUMENT, document)
      publishedShellVersion = version
    }
  })
  shellWrite = write.catch(() => {})
  await write
}

async function seedFreshInstallation(cache) {
  // The first page was loaded without a worker. Use the public root even
  // when that page was opened with a query or at a different path.
  if (!self.registration.active && await cachedAppDocument(cache)) return
  return refreshPublicRoot(cache, 0)
}

// After successful import, keep the workspace ready for offline use. The
// document, never a client message, supplies the versioned asset paths.
self.addEventListener('message', event => {
  if (event.data?.type === 'session-validated') return confirmAccess(event)
  if (event.data?.type !== 'workspace-loaded') return
  const version = ++nextNavigation
  event.waitUntil(caches.open(SHELL).then(cache =>
    refreshPublicRoot(cache, version, undefined, true)).catch(() => {}))
})

async function refreshPublicRoot(cache, version, navigation, workspaceLoaded = false) {
  const request = new Request(new URL('/', self.location.origin), {
    referrer: '', signal: navigation,
    credentials: 'omit', cache: 'no-store', redirect: 'error', headers: { accept: 'text/html' },
  })
  const { signal, stop } = requestDeadline(request, 2500)
  try {
    const document = await fetch(request, { signal })
    const assets = await shellAssets(document)
    if (!assets || signal.aborted || version < latestOriginResponse) return
    latestOriginResponse = version
    // The first page may already have downloaded the versioned assets.
    await refreshShell(cache, document, assets, version, signal, { cache: 'force-cache', credentials: 'omit', referrer: '' }, workspaceLoaded)
  } finally {
    stop()
  }
}

function isInfoAddress(url) {
  return !url.search && /^\/(?:privacy|support|terms|delete-account)(?:\.html)?$/.test(url.pathname)
}

function requestDeadline(req, ms) {
  const controller = new AbortController()
  const abort = () => controller.abort(req.signal.reason)
  req.signal?.addEventListener('abort', abort, { once: true })
  if (req.signal?.aborted) abort()
  const timer = setTimeout(() => controller.abort(new Error('Navigation timed out')), ms)
  return {
    signal: controller.signal,
    stop() {
      clearTimeout(timer)
      req.signal?.removeEventListener('abort', abort)
    },
  }
}

// Keep only a denial flag, never the challenge body. A navigation already
// in flight when the challenge arrived cannot clear it. Neither can an
// anonymous install, a room-link refresh or a workspace-loaded message.
const REAUTH_REQUIRED = '/__honmaru_reauth_required__'
let challengeEpoch = 0
let blocked = false
let accessWrite = Promise.resolve()

function requireSignIn(cache) {
  challengeEpoch++
  blocked = true
  accessWrite = accessWrite.then(async () => {
    const store = await cache
    await store.put(REAUTH_REQUIRED, new Response(null))
  }).catch(() => {}) // Stay blocked in memory if storage fails.
  return accessWrite
}

// The marker owns its list of browser-assigned window IDs. Replacing it
// on each challenge also invalidates every earlier tab across restarts.
// Empty markers from older workers have no eligible windows.
async function eligibleClients(store) {
  const marker = await store.match(REAUTH_REQUIRED)
  if (!marker) return null
  const text = await marker.clone().text()
  return text ? JSON.parse(text) : []
}

function rememberClient(cache, epoch, id) {
  accessWrite = accessWrite.then(async () => {
    const store = await cache
    const ids = await eligibleClients(store)
    if (!ids || epoch !== challengeEpoch) return
    // Bound abandoned launches without retaining URLs or session data.
    await store.put(REAUTH_REQUIRED, new Response(JSON.stringify([...ids.slice(-63), id])))
  }).catch(() => {})
  return accessWrite
}

function confirmAccess(event) {
  if (event.source?.type !== 'window') return
  const epoch = challengeEpoch
  const id = event.source.id
  accessWrite = accessWrite.then(async () => {
    const store = await caches.open(SHELL)
    const ids = await eligibleClients(store)
    if (!ids?.includes(id) || epoch !== challengeEpoch) return
    await store.delete(REAUTH_REQUIRED)
    if (epoch === challengeEpoch) blocked = false
  }).catch(() => {})
  event.waitUntil(accessWrite)
}

async function mayReplay(store) {
  return !blocked && !await store.match(REAUTH_REQUIRED) && !blocked
}

async function offlineDocument(req, url, cache) {
  req.signal?.throwIfAborted()
  const document = await cache.then(async store => {
    if (!store || hasSessionHeaders(req)) return null
    if (isInfoAddress(url)) return store.match(req)
    // HTML and assets can fail independently. After the document deadline,
    // give the browser a usable shell if an evicted file can still be fetched.
    const repair = requestDeadline(req, 1500)
    const hit = await cachedAppDocument(store, repair.signal, true).finally(repair.stop)
    return hit && await mayReplay(store) ? hit : null
  }).catch(() => null)
  req.signal?.throwIfAborted()
  return document || retryDocument()
}

function retryDocument() {
  return new Response(
    '<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Honmaru AI</title><body><h1>画面を読み込めませんでした</h1><p>The page could not load. 通信状態を確認して、再試行してください。</p><p><a href="">再試行 / Try again</a></p></body></html>',
    { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  )
}

// HTTP 200 can also be a login page. Require the app's explicit marker
// before a stalled document can be replaced with a verified cached shell.
async function hasShellPrefix(document) {
  const prefix = '<!doctype html>\n<html lang="en" data-honmaru-shell>'
  const reader = document.clone().body?.getReader()
  if (!reader) return false
  let text = ''
  try {
    while (text.length < prefix.length) {
      const { done, value } = await reader.read()
      if (done) return false
      text += new TextDecoder().decode(value.subarray(0, prefix.length - text.length))
      if (!prefix.startsWith(text)) return false
    }
    return true
  } finally {
    reader.cancel().catch(() => {})
  }
}

function isRedirect(document) {
  return document.type === 'opaqueredirect' || document.redirected || [301, 302, 303, 307, 308].includes(document.status)
}

function serveNavigation(event, url) {
  const req = event.request
  const publicRequest = !hasSessionHeaders(req)
  // Embedded navigations must see the origin's frame policy or redirect.
  const topLevel = !req.destination || req.destination === 'document'
  const app = publicRequest && topLevel && isAppAddress(url)
  // Reloads must reach the origin, including the reload after a lazy chunk
  // disappears from a previous deploy.
  const fastShell = app && req.cache === 'default' && !req.headers.has('cache-control') && !req.headers.has('pragma')
  // Shared links stay network-first. Never persist their HTML or forward
  // their query, cookies or referrer to the public shell request.
  const shared = publicRequest && topLevel && !app &&
    (url.pathname.startsWith('/c/') || url.pathname === '/' || url.pathname === '/index.html')
  const version = app || shared ? ++nextNavigation : 0
  const cache = caches.open(SHELL).catch(() => null)
  // Keep the deadline through the background refresh, including response
  // bodies and any missing assets fetched for the new shell.
  const { signal, stop } = requestDeadline(req, navigator.onLine === false ? 8000 : 10000)
  const cancelled = new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason)
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  // Ask the origin on every ordinary launch. A cached success can hide
  // a login challenge, and identical pending cache reads serialize tabs.
  const epoch = challengeEpoch
  const options = app ? { signal, cache: 'no-store' } : { signal }
  const network = Promise.race([fetch(req, options), cancelled])
  // A rejected fetch can signal a lost connection while the browser still
  // reports online. Our own deadline is different: a login or denial may
  // still be pending. Never treat an aborted request as a network failure.
  const unavailable = error => {
    const disconnected = error instanceof TypeError && !signal.aborted
    const recoverable = app || url.pathname.startsWith('/c/') || isInfoAddress(url)
    if (publicRequest && topLevel && (navigator.onLine === false || (disconnected && recoverable))) {
      return offlineDocument(req, url, cache)
    }
    return retryDocument()
  }
  const checked = network.then(async document => {
    if (!app && !shared) return { document }
    if (canSaveDocument(document)) {
      // Reloads and room links can stream while the prefix is checked.
      const marker = hasShellPrefix(document).then(async marked => {
        if (!marked) await requireSignIn(cache)
        else if (event.resultingClientId) await rememberClient(cache, epoch, event.resultingClientId)
        return marked
      }, () => null)
      return { document, marker }
    }
    if (isRedirect(document) || [200, 401, 403].includes(document.status)) await requireSignIn(cache)
    return { document }
  })
  const response = checked.then(async ({ document, marker }) => {
    if (!fastShell || !marker) return document
    const marked = await marker
    if (marked === null) return retryDocument()
    if (!marked) return document
    const full = document.clone().arrayBuffer().then(() => document, () => offlineDocument(req, url, cache))
    let grace
    const warm = new Promise(resolve => { grace = setTimeout(resolve, DOCUMENT_GRACE_MS) })
      .then(() => cache.then(async store => {
        const version = publishedShellVersion
        const hit = await cachedAppDocument(store)
        const current = version === publishedShellVersion ? hit : await cachedAppDocument(store)
        return current && await mayReplay(store) ? current : null
      })).catch(() => null)
      .then(hit => hit || full)
    return Promise.race([full, warm]).finally(() => clearTimeout(grace))
  }, unavailable)
  event.respondWith(response.then(document => {
    req.signal?.throwIfAborted()
    return document
  }))
  event.waitUntil(checked.then(async ({ document, marker }) => {
    const cacheable = publicRequest && canSaveDocument(document)
    const copy = cacheable && (app || isInfoAddress(url)) ? document.clone() : null
    if (marker && !await marker) return
    if (shared && marker) {
      const store = await cache
      if (store && !signal.aborted) await refreshPublicRoot(store, version, signal)
      return
    }
    // Wait for the full app document before letting it supersede a pending publication.
    const assets = app && copy ? await shellAssets(copy) : null
    if (app && version >= latestOriginResponse && !signal.aborted) {
      // A server error cannot supersede a usable release another tab is staging.
      if (document.status < 500 || isRedirect(document)) latestOriginResponse = version
    }
    if (!copy) return
    const store = await cache
    if (!store) return
    if (app) {
      await refreshShell(store, copy, assets, version, signal)
    } else await store.put(req, copy)
  }).catch(() => {}).finally(stop))
}

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  // Only this origin: the Worker is another origin and never cached here —
  // a cached session response would be a stale feed served as fresh.
  if (url.origin !== self.location.origin) return

  if (req.mode === 'navigate') {
    serveNavigation(event, url)
    return
  }

  // A relay behind the app origin still needs to authenticate every read.
  if (hasSessionHeaders(req)) return

  // Built assets carry a hash in their name and never change under it;
  // everything else on this origin is small and safe to keep. Cache first,
  // fill from the network.
  event.respondWith(
    caches.match(req).then((hit) => validAssetResponse(url, hit) ? hit : fetch(req).then((res) => {
      if (validAssetResponse(url, res)) {
        const copy = res.clone()
        caches.open(SHELL).then((cache) => cache.put(req, copy)).catch(() => {})
      }
      return res
    }))
  )
})

// Raster images: Chrome does not reliably draw an SVG notification icon, and
// Android's status-bar badge must be a monochrome PNG (only its alpha is
// used). Firefox ignores `badge`, and draws the icon.
const ICON = '/icon-192.png'
const BADGE = '/badge-96.png'

/// What a push says, turned into what the notification shows. Pure, so the
/// shape is tested rather than hoped for (sw.test.ts loads this file).
function notificationFor(data) {
  const appTag = data.kind === 'app_activity' && data.appId && data.orgId
    ? `${data.orgId}|app:${data.appId}`
    : null
  const tag = data.tag || data.cardId || appTag || 'honmaru'
  const at = Date.parse(data.at || '')
  return {
    title: data.title || (data.kind === 'app_activity' && data.appName) || 'Honmaru AI',
    options: {
      body: data.body || '',
      tag,
      // A second message in a conversation replaces the first (one entry per
      // conversation, as Discord and Slack do) — and must still make a sound
      // and show, or every message after the first arrives in silence. The
      // same for a card: a comment, a mention or its answer replaced what was
      // on screen for it without a sound. Only a repeat of the very same
      // event is quiet (alreadyShown, below).
      // `renotify` without a tag throws in Chrome; the tag is always set.
      renotify: true,
      timestamp: Number.isFinite(at) ? at : Date.now(),
      data: {
        cardId: data.cardId || null,
        messageId: data.messageId || null,
        // A reply's thread: reading the thread takes it down.
        thread: data.parentId || null,
        orgId: data.orgId || null,
        channel: data.channel || null,
        url: data.url || null,
        kind: data.kind || null,
        appId: data.kind === 'app_activity' ? data.appId || null : null,
        appName: data.kind === 'app_activity' ? data.appName || null : null,
        tableId: data.kind === 'app_activity' ? data.tableId || null : null,
        rowId: data.kind === 'app_activity' ? data.rowId || null : null,
        // The server's time for the message (created_at), the same one the
        // open tab puts on its own notification for it.
        at: data.at || null,
      },
      icon: ICON,
      badge: BADGE,
    },
  }
}

/// The open tab may have shown this very message or card already, the moment
/// its socket heard it (utils/notifications.ts, same tag). Then the push
/// replaces it without a second sound. A push must still show something —
/// `userVisibleOnly` — so it is replaced, never skipped.
function alreadyShown(existing, data) {
  return existing.some((n) => {
    const d = n.data || {}
    if (data.kind === 'app_activity') return Boolean(data.messageId && d.kind === 'app_activity' && d.appId === data.appId && d.messageId === data.messageId)
    return (data.messageId && d.messageId === data.messageId) || (data.cardId && d.cardId === data.cardId && data.kind === d.kind)
  })
}

/// A notification on screen for a later message than this push's (the tab
/// announced a newer one while this push waited its minute).
function newerShown(existing, data) {
  const at = Date.parse(data.at || '')
  if (!Number.isFinite(at)) return null
  return existing.find((n) => {
    const d = n.data || {}
    const sameStream = data.kind === 'app_activity'
      ? d.kind === 'app_activity' && d.orgId === data.orgId && d.appId === data.appId
      : d.kind === 'message'
    return sameStream && Date.parse(d.at || '') > at
  }) || null
}

async function showPush(data) {
  const { title, options } = notificationFor(data)
  if (options.renotify) {
    const existing = await self.registration.getNotifications({ tag: options.tag }).catch(() => [])
    // Never roll the conversation back to an older message, and never ring
    // for one already announced: show the newer one again, quietly.
    const newer = newerShown(existing, data)
    if (newer) {
      return self.registration.showNotification(newer.title, {
        body: newer.body, tag: options.tag, data: newer.data, timestamp: newer.timestamp,
        icon: ICON, badge: BADGE, renotify: false,
      })
    }
    if (alreadyShown(existing, data)) options.renotify = false
  }
  return self.registration.showNotification(title, options)
}

self.addEventListener('push', (event) => {
  let data = {}
  try { data = event.data ? event.data.json() : {} } catch { data = { title: event.data && event.data.text() } }
  data = data || {}
  const work = [showPush(data)]
  if (typeof data.badge === 'number' && 'setAppBadge' in navigator) {
    work.push((data.badge > 0 ? navigator.setAppBadge(data.badge) : navigator.clearAppBadge()).catch(() => {}))
  }
  event.waitUntil(Promise.all(work))
})

/// Where a tapped notification leads, as this app's address: the card, or
/// the message, in its own workspace (`#/feed/<id>/<orgId>` and
/// `#/m/<id>/<orgId>` switch to it).
function hashFor(data) {
  if (data.kind === 'app_activity') {
    if (!/^[\w-]{1,80}$/.test(data.appId || '') || !/^[\w:.@|+/-]{1,160}$/.test(data.orgId || '')) return '#/apps'
    const tableId = typeof data.tableId === 'string' && /^[\w-]{1,100}$/.test(data.tableId) ? data.tableId : ''
    const rowId = typeof data.rowId === 'string' && /^[\w-]{1,100}$/.test(data.rowId) ? data.rowId : ''
    const base = `#/apps/${encodeURIComponent(data.appId)}/${encodeURIComponent(data.orgId)}`
    if ((data.tableId || data.rowId) && (!tableId || !rowId)) return '#/apps'
    if (!tableId || !rowId) return base
    const params = new URLSearchParams('chat=1')
    params.set('table', tableId); params.set('row', rowId)
    return `${base}?${params}`
  }
  if (data.cardId) return '#/feed/' + encodeURIComponent(data.cardId) + (data.orgId ? '/' + encodeURIComponent(data.orgId) : '')
  if (data.messageId) return '#/m/' + encodeURIComponent(data.messageId) + (data.orgId ? '/' + encodeURIComponent(data.orgId) : '')
  return ''
}

/// Which open window to bring forward: the one in front, else one that can
/// be seen, else any window of the app itself — never privacy.html or a
/// support page, which cannot open a card.
function pickWindow(windows, scope) {
  const app = windows.filter((c) => {
    try {
      const path = new URL(c.url).pathname.replace(/\/index\.html$/, '/')
      return c.url.startsWith(scope) && !/\.html?$/.test(path)
    } catch { return false }
  })
  return app.find((c) => c.focused) || app.find((c) => c.visibilityState === 'visible') || app[0] || null
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const data = event.notification.data || {}
  const hash = hashFor(data)
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      const client = pickWindow(windows, self.registration.scope)
      if (!client) {
        const target = new URL(self.registration.scope)
        target.hash = hash
        return self.clients.openWindow(target.toString())
      }
      // The open app goes there itself (Dashboard listens), rather than a
      // second tab opening beside it.
      client.postMessage(data.kind === 'app_activity'
        ? { type: 'open-app-activity', appId: data.appId || null, appName: data.appName || null, tableId: data.tableId || null, rowId: data.rowId || null, orgId: data.orgId || null, hash }
        : data.messageId && !data.cardId
        ? { type: 'open-message', messageId: data.messageId, orgId: data.orgId || null, hash }
        : { type: 'open-card', cardId: data.cardId || null, orgId: data.orgId || null, hash })
      return 'focus' in client ? client.focus() : undefined
    })
  )
})

// The browser replaced this subscription (Firefox does when it rotates its
// push service keys; any browser may when one expires). Make a new one with
// the same key at once, so pushes keep arriving, and ask any open page to
// hand it to the Worker — the page has the session; this worker does not.
// A page opened later does the same on its own (utils/push.ts resyncWebPush).
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    const old = event.oldSubscription
    let key = old && old.options && old.options.applicationServerKey
    // Firefox for Android (and Firefox before 137) says nothing about the
    // old one: subscribe with the key the page kept. None kept means push
    // was turned off here, and stays off.
    if (!key) {
      const kept = await caches.open(PUSH_KEY_CACHE).then((c) => c.match(PUSH_KEY)).catch(() => null)
      key = kept ? await kept.text().catch(() => '') : ''
    }
    const current = await self.registration.pushManager.getSubscription().catch(() => null)
    if (!event.newSubscription && !current && key) {
      await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }).catch(() => null)
    }
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of windows) client.postMessage({ type: 'push-resync' })
  })())
})
