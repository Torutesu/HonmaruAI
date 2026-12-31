import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import source from '../public/sw.js?raw'
import indexHtml from '../index.html?raw'
import privacyHtml from '../public/privacy.html?raw'
import supportHtml from '../public/support.html?raw'
import deleteAccountHtml from '../public/delete-account.html?raw'
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

// public/sw.js itself, run with just enough of a service worker around it
// (its globals handed in as parameters): what a push shows, and where a
// click goes.

type Handler = (event: Record<string, unknown>) => void
interface Shown { title: string; options: Record<string, unknown> & { data: Record<string, unknown> } }

type Existing = { title?: string; body?: string; timestamp?: number; data: Record<string, unknown> }

type CacheKey = string | { url: string }
const keyOf = (key: CacheKey) => {
  const url = new URL(typeof key === 'string' ? key : key.url, 'https://app.example')
  return url.pathname + url.search
}
const answer = (value: unknown) => (typeof value === 'string' ? { text: async () => value } : value)

function worker(opts: {
  online?: boolean
  publicIndex?: string
  upgrading?: boolean
  windows?: Array<Record<string, unknown>>; existing?: Existing[]; cached?: Record<string, Record<string, unknown>>; subscribed?: boolean
  fetch?: (req: { url: string }, options?: { signal: AbortSignal }) => Promise<Response>
  beforeCacheMatch?: (path: string) => Promise<void> | void
} = {}) {
  const handlers: Record<string, Handler> = {}
  const shown: Shown[] = []
  const subscribed: unknown[] = []
  const store = new Map(Object.entries(opts.cached || {}).map(([name, entries]) => [name, new Map(Object.entries(entries))]))
  const deleted: string[] = []
  const caches = {
    open: async (name: string) => {
      if (!store.has(name)) store.set(name, new Map())
      const entries = store.get(name)!
      return {
        keys: async () => [...entries.keys()].map(path => new Request(new URL(path, 'https://app.example'))),
        match: async (key: CacheKey) => {
          const path = keyOf(key)
          if (opts.beforeCacheMatch) await opts.beforeCacheMatch(path)
          return entries.has(path) ? answer(entries.get(path)) : undefined
        },
        put: async (key: CacheKey, value: unknown) => { entries.set(keyOf(key), value) },
        delete: async (key: CacheKey) => entries.delete(keyOf(key)),
        addAll: async () => {},
      }
    },
    match: async (key: CacheKey) => {
      for (const entries of store.values()) if (entries.has(keyOf(key))) return answer(entries.get(keyOf(key)))
      return undefined
    },
    keys: async () => [...store.keys()],
    delete: async (name: string) => { deleted.push(name); return store.delete(name) },
  }
  const opened: string[] = []
  const posted: Array<{ id: string; message: Record<string, unknown> }> = []
  const focused: string[] = []
  const windows = (opts.windows || []).map((w) => ({
    ...w,
    postMessage: (message: Record<string, unknown>) => posted.push({ id: String(w.id), message }),
    focus: async () => { focused.push(String(w.id)) },
  }))
  const self = {
    location: { origin: 'https://app.example' },
    addEventListener: (name: string, fn: Handler) => { handlers[name] = fn },
    skipWaiting: async () => {},
    registration: {
      active: opts.upgrading ? {} : null,
      scope: 'https://app.example/',
      showNotification: async (title: string, options: Shown['options']) => { shown.push({ title, options }) },
      getNotifications: async () => opts.existing || [],
      pushManager: {
        getSubscription: async () => (opts.subscribed ? {} : null),
        subscribe: async (o: unknown) => { subscribed.push(o); return {} },
      },
    },
    clients: {
      matchAll: async () => windows,
      openWindow: async (url: string) => { opened.push(url) },
      claim: async () => {},
    },
  }
  new Function('self', 'caches', 'fetch', 'navigator', source.replace("'__PUBLIC_INDEX_HTML__'", () => JSON.stringify(opts.publicIndex ?? '')))(self, caches, opts.fetch || (() => Promise.reject(new Error('offline'))), { onLine: opts.online ?? false })
  const fire = async (name: string, event: Record<string, unknown>) => {
    let work: Promise<unknown> = Promise.resolve()
    handlers[name]({ ...event, waitUntil: (p: Promise<unknown>) => { work = p } })
    await work
  }
  const push = (data: Record<string, unknown>) => fire('push', { data: { json: () => data, text: () => JSON.stringify(data) } })
  const click = (data: Record<string, unknown>) => fire('notificationclick', { notification: { data, close: () => {} } })
  type FetchOptions = { resultingClientId?: string; mode?: string; destination?: string; cache?: string; signal?: AbortSignal; headers?: Headers }
  const dispatchFetch = (path: string, options: FetchOptions = {}) => {
    let answered: Promise<Response> | undefined
    let work: Promise<unknown> = Promise.resolve()
    handlers.fetch({
      resultingClientId: options.resultingClientId,
      request: { url: `https://app.example${path}`, method: 'GET', mode: 'navigate', destination: 'document', cache: 'default', headers: new Headers(), ...options },
      respondWith: (p: Promise<Response>) => { answered = p },
      waitUntil: (p: Promise<unknown>) => { work = p },
    })
    return { response: answered, work }
  }
  const startNavigation = (path: string, options: FetchOptions = {}) => {
    const { response, work } = dispatchFetch(path, options)
    if (!response) throw new Error(`${path} was not answered`)
    return { response, work }
  }
  const navigate = async (path: string, mode = 'navigate') => {
    const { response, work } = startNavigation(path, { mode })
    const res = await response
    await work
    await new Promise((resolve) => setTimeout(resolve, 0))
    return res
  }
  const cachedResponse = (path: string) => caches.match(path) as Promise<Response | undefined>
  return { shown, opened, posted, focused, push, click, fire, subscribed, deleted, navigate, dispatchFetch, startNavigation, cachedResponse }
}

describe('a push, shown', () => {
  it('uses raster icons, keeps the workspace, and rings again for a new message in the same conversation', async () => {
    const w = worker()
    await w.push({ title: 'Mika Â· #cafe', body: 'Hi', kind: 'message', tag: 'org1|b:cafe', orgId: 'org1', channel: 'b:cafe', messageId: 'm1' })
    expect(w.shown).toHaveLength(1)
    const { options } = w.shown[0]
    expect(options.icon).toBe('/icon-192.png')
    expect(options.badge).toBe('/badge-96.png')
    expect(options.tag).toBe('org1|b:cafe')
    expect(options.renotify).toBe(true)
    expect(options.data).toMatchObject({ messageId: 'm1', orgId: 'org1', channel: 'b:cafe' })
    expect(typeof options.timestamp).toBe('number')
  })

  it('replaces, without a second sound, a message the open tab already showed', async () => {
    const w = worker({ existing: [{ data: { messageId: 'm1' } }] })
    await w.push({ title: 'Mika', body: 'Hi', kind: 'message', tag: 'org1|dm:mika', orgId: 'org1', messageId: 'm1' })
    expect(w.shown[0].options.renotify).toBe(false)
  })

  it('still rings for the next message in that conversation', async () => {
    const w = worker({ existing: [{ data: { messageId: 'm1' } }] })
    await w.push({ title: 'Mika', body: 'Again', kind: 'message', tag: 'org1|dm:mika', orgId: 'org1', messageId: 'm2' })
    expect(w.shown[0].options.renotify).toBe(true)
  })

  it('never rolls a conversation back to an older message the tab already moved past', async () => {
    const w = worker({ existing: [{ title: 'Bob', body: 'second', timestamp: 2000, data: { messageId: 'm2', kind: 'message', at: '2026-01-01T00:00:02.000Z' } }] })
    await w.push({ title: 'Bob', body: 'first', kind: 'message', tag: 'org1|dm:bob', orgId: 'org1', messageId: 'm1', at: '2026-01-01T00:00:01.000Z' })
    expect(w.shown).toHaveLength(1)
    expect(w.shown[0].title).toBe('Bob')
    expect(w.shown[0].options).toMatchObject({ body: 'second', renotify: false, tag: 'org1|dm:bob' })
    expect(w.shown[0].options.data).toMatchObject({ messageId: 'm2' })
  })

  it('never rolls one App activity stream back to an older held push', async () => {
    const w = worker({ existing: [{ title: 'Tasks', body: 'Latest mention', timestamp: 2000, data: { kind: 'app_activity', orgId: 'team:one', appId: 'app_tasks', messageId: '43', at: '2026-01-01T00:00:02.000Z' } }] })
    await w.push({ title: 'Tasks', body: 'Older mention', kind: 'app_activity', orgId: 'team:one', appId: 'app_tasks', messageId: '42', at: '2026-01-01T00:00:01.000Z' })
    expect(w.shown).toHaveLength(1)
    expect(w.shown[0]).toMatchObject({ title: 'Tasks', options: { body: 'Latest mention', renotify: false, data: { messageId: '43', appId: 'app_tasks' } } })
  })

  it('still rings for a message newer than the one on screen', async () => {
    const w = worker({ existing: [{ title: 'Bob', body: 'first', data: { messageId: 'm1', kind: 'message', at: '2026-01-01T00:00:01.000Z' } }] })
    await w.push({ title: 'Bob', body: 'second', kind: 'message', tag: 'org1|dm:bob', orgId: 'org1', messageId: 'm2', at: '2026-01-01T00:00:02.000Z' })
    expect(w.shown[0].options).toMatchObject({ body: 'second', renotify: true })
    expect(w.shown[0].options.data).toMatchObject({ at: '2026-01-01T00:00:02.000Z' })
  })

  it('rings for something new on a card already on screen, not for the same thing again, and always has a tag', async () => {
    // A comment on a card whose request is still on screen used to replace
    // it without a sound: it looked as if the comment never came.
    const comment = worker({ existing: [{ data: { cardId: 'c1', kind: 'created' } }] })
    await comment.push({ title: 'Mika commented', body: 'Can we wait?', kind: 'commented', cardId: 'c1' })
    expect(comment.shown[0].options).toMatchObject({ tag: 'c1', renotify: true })
    const again = worker({ existing: [{ data: { cardId: 'c1', kind: 'created' } }] })
    await again.push({ title: 'New decision', body: 'Budget', kind: 'created', cardId: 'c1' })
    expect(again.shown[0].options).toMatchObject({ tag: 'c1', renotify: false })
    await again.push({ title: 'Plain' })
    expect(again.shown[1].options.tag).toBe('honmaru')
  })

  it('shows app activity with its app and record metadata without changing message/card payloads', async () => {
    const w = worker()
    await w.push({ kind: 'app_activity', title: 'Tasks', body: 'Aiko mentioned you', orgId: 'team:one', appId: 'app_tasks', messageId: '42', tableId: 'table_tasks', rowId: 'row_42' })
    expect(w.shown).toHaveLength(1)
    expect(w.shown[0]).toMatchObject({ title: 'Tasks', options: {
      body: 'Aiko mentioned you', tag: 'team:one|app:app_tasks',
      data: { kind: 'app_activity', orgId: 'team:one', appId: 'app_tasks', appName: null, messageId: '42', tableId: 'table_tasks', rowId: 'row_42' },
    } })
  })

  it('quietly replaces the same App activity message only within that App', async () => {
    const existing = [{ data: { kind: 'app_activity', appId: 'app_tasks', messageId: '42' } }]
    const same = worker({ existing })
    await same.push({ kind: 'app_activity', appId: 'app_tasks', messageId: '42', orgId: 'team:one' })
    expect(same.shown[0].options.renotify).toBe(false)
    const other = worker({ existing })
    await other.push({ kind: 'app_activity', appId: 'app_notes', messageId: '42', orgId: 'team:one' })
    expect(other.shown[0].options.renotify).toBe(true)
  })
})

describe('a notification, clicked', () => {
  let w: ReturnType<typeof worker>

  it('opens the message in its own workspace when no window is open', async () => {
    w = worker()
    await w.click({ messageId: 'm1', orgId: 'org 2' })
    expect(w.opened).toEqual(['https://app.example/#/m/m1/org%202'])
  })

  it('opens the card when no window is open', async () => {
    w = worker()
    await w.click({ cardId: 'c1' })
    expect(w.opened).toEqual(['https://app.example/#/feed/c1'])
  })

  describe('with windows open', () => {
    beforeEach(() => {
      w = worker({
        windows: [
          { id: 'privacy', url: 'https://app.example/privacy.html', focused: true, visibilityState: 'visible' },
          { id: 'background', url: 'https://app.example/#/list', focused: false, visibilityState: 'hidden' },
          { id: 'front', url: 'https://app.example/index.html#/feed', focused: false, visibilityState: 'visible' },
        ],
      })
    })

    it('brings forward the app window that can be seen â€” never the privacy page â€” and tells it where to go', async () => {
      await w.click({ messageId: 'm1', orgId: 'org1' })
      expect(w.opened).toEqual([])
      expect(w.focused).toEqual(['front'])
      expect(w.posted).toEqual([{ id: 'front', message: { type: 'open-message', messageId: 'm1', orgId: 'org1', hash: '#/m/m1/org1' } }])
    })

    it('sends a card to the card', async () => {
      await w.click({ cardId: 'c1', orgId: 'org1' })
      expect(w.posted[0].message).toEqual({ type: 'open-card', cardId: 'c1', orgId: 'org1', hash: '#/feed/c1/org1' })
    })

    it('routes app activity to its record conversation in the owning workspace', async () => {
      await w.click({ kind: 'app_activity', appId: 'app_tasks', orgId: 'team:one', messageId: '42', tableId: 'table_tasks', rowId: 'row_42' })
      expect(w.posted[0].message).toEqual({ type: 'open-app-activity', appId: 'app_tasks', appName: null, orgId: 'team:one', tableId: 'table_tasks', rowId: 'row_42', hash: '#/apps/app_tasks/team%3Aone?chat=1&table=table_tasks&row=row_42' })
    })
  })

  it('opens an app-level conversation without inventing a record scope', async () => {
    const w = worker()
    await w.click({ kind: 'app_activity', appId: 'app_tasks', orgId: 'team:one', messageId: '42' })
    expect(w.opened).toEqual(['https://app.example/#/apps/app_tasks/team%3Aone'])
  })
})

describe('a subscription the browser replaced', () => {
  it('asks every open window to hand the new one to the Worker', async () => {
    const w = worker({ windows: [{ id: 'a', url: 'https://app.example/' }] })
    await w.fire('pushsubscriptionchange', { oldSubscription: { options: { applicationServerKey: new ArrayBuffer(65) } }, newSubscription: null })
    expect(w.subscribed).toHaveLength(1)
    expect(w.posted).toEqual([{ id: 'a', message: { type: 'push-resync' } }])
  })

  it('subscribes again with the kept key when the browser does not say which one it dropped (Firefox for Android)', async () => {
    const w = worker({ cached: { 'honmaru-push': { '/push-key': 'BKEY' } } })
    await w.fire('pushsubscriptionchange', { oldSubscription: null, newSubscription: null })
    expect(w.subscribed).toEqual([{ userVisibleOnly: true, applicationServerKey: 'BKEY' }])
  })

  it('stays off when push was turned off here (no key kept), or already has a subscription', async () => {
    const off = worker()
    await off.fire('pushsubscriptionchange', { oldSubscription: null, newSubscription: null })
    expect(off.subscribed).toEqual([])
    const has = worker({ cached: { 'honmaru-push': { '/push-key': 'BKEY' } }, subscribed: true })
    await has.fire('pushsubscriptionchange', { oldSubscription: null, newSubscription: null })
    expect(has.subscribed).toEqual([])
  })
})

describe('a new version of the worker', () => {
  it('clears old shell caches but keeps the push key', async () => {
    const w = worker({ cached: { 'honmaru-shell-v2': {}, 'honmaru-shell-v3': {}, 'honmaru-push': { '/push-key': 'BKEY' } } })
    await w.fire('activate', {})
    expect(w.deleted).toEqual(['honmaru-shell-v2'])
  })
})

describe('the offline shell', () => {
  const page = (html: string | ReadableStream<Uint8Array>, path = '/') => {
    const withUrl = (res: Response): Response => Object.defineProperties(res, {
      url: { value: `https://app.example${path}` },
      clone: { value: () => withUrl(Response.prototype.clone.call(res)) },
    })
    return withUrl(new Response(html, { headers: { 'content-type': 'text/html' } }))
  }
  const entry = '/assets/index-old.js'
  const preload = '/assets/common-shared.js'
  const stylesheet = '/assets/index-old.css'
  const built = indexHtml.replace('/src/main.tsx', entry)
    .replace('</head>', `<link rel="modulepreload" href="${preload}"><link rel="stylesheet" href="${stylesheet}"></head>`)
  const assets: Record<string, Response> = {
    [entry]: new Response('', { headers: { 'content-type': 'text/javascript' } }),
    [preload]: new Response('', { headers: { 'content-type': 'text/javascript' } }),
    [stylesheet]: new Response('', { headers: { 'content-type': 'text/css' } }),
    '/startup-v2.js': new Response('', { headers: { 'content-type': 'text/javascript' } }),
    '/startup-v1.css': new Response('', { headers: { 'content-type': 'text/css' } }),
  }
  const warmed = (html = page(built)): Record<string, Record<string, Response>> => ({ 'honmaru-shell-v3': { ...assets, '/': html } })
  const deferred = () => {
    let deliver!: (res: Response) => void
    const response = new Promise<Response>(resolve => { deliver = resolve })
    return { deliver, response }
  }
  // Online for whatever `pages` names, offline otherwise.
  const site = (pages: Record<string, string>) => async (req: { url: string }) => {
    const path = new URL(req.url).pathname
    const html = pages[path]
    if (html === undefined) throw new Error('offline')
    return page(html, path)
  }

  it.each([entry, '/assets/app-fixture.js'])('opens %s offline after the first install', async module => {
    const html = built.replace(entry, module)
    const fetch = vi.fn(async (req: { url: string }) => {
      const path = new URL(req.url).pathname
      return path === '/' ? page(html) : assets[path === module ? entry : path].clone()
    })
    const w = worker({ fetch })
    await w.fire('install', {})
    const requested = fetch.mock.calls.map(([req]) => new URL(req.url).pathname)
    fetch.mockRejectedValue(new Error('offline'))
    const reopened = await w.startNavigation('/deep-link?lang=en').response
    expect(reopened.status).toBe(200)
    expect(await reopened.text()).toBe(html)
    expect(fetch.mock.calls[0]?.[0]).toMatchObject({ url: 'https://app.example/', credentials: 'omit' })
    expect(fetch.mock.calls[1]?.[0]).toMatchObject({ cache: 'force-cache' })
    expect(requested.sort()).toEqual(['/', ...Object.keys(assets).map(path => path === entry ? module : path)].sort())
  })

  it.each(['ready', 'interrupted', 'private', 'rollback'])('refreshes only the public root after a room link (%s)', async state => {
    const room = '/c/b%3Akitchen?org=fixture'
    const fresh = built.replace(entry, '/assets/index-new.js')
    const fetch = vi.fn(async (req: { url: string }) => {
      const url = new URL(req.url)
      if (url.pathname !== '/' && !url.pathname.startsWith('/assets/')) return page(fresh + 'private query', room)
      if (url.pathname === '/') {
        const root = page(state === 'rollback' ? built : fresh)
        if (state === 'private') root.headers.set('cache-control', 'private')
        return root
      }
      if (state === 'interrupted') throw new Error('offline')
      return assets[entry].clone()
    })
    const cached = warmed()
    if (state === 'rollback') {
      cached['honmaru-shell-v3']['/__honmaru_cached_document__'] = page(fresh)
      cached['honmaru-shell-v3']['/assets/index-new.js'] = assets[entry].clone()
    }
    const w = worker({ cached, fetch })
    expect(await (await w.navigate(room)).text()).toBe(fresh + 'private query')
    expect(await w.cachedResponse(room)).toBeUndefined()
    expect(fetch.mock.calls[1]?.[0]).toMatchObject({ url: 'https://app.example/', credentials: 'omit', referrer: '' })
    fetch.mockRejectedValue(new Error('offline'))
    expect(await (await w.navigate('/')).text()).toBe(state === 'ready' ? fresh : built)
  })

  it('requires an executable module entry instead of a preload alone', async () => {
    const html = built.replace(`<script type="module" src="${entry}"></script>`, `<link rel="modulepreload" href="${entry}">`)
    const w = worker({ fetch: async req => {
      const path = new URL(req.url).pathname
      return path === '/' ? page(html) : assets[path].clone()
    } })
    await w.fire('install', {})
    expect(await w.cachedResponse('/__honmaru_cached_document__')).toBeUndefined()
  })

  it('rebuilds the public shell when the previous worker saved a room link over root', async () => {
    const cached = warmed(page(built + 'private', '/c/b%3Aroom?via=fixture'))
    delete cached['honmaru-shell-v3'][entry]
    const fetch = vi.fn(async (req: { url: string }) =>
      new URL(req.url).pathname === '/' ? page(built) : assets[entry].clone())
    const w = worker({ cached, fetch, upgrading: true })
    await w.fire('install', {})
    fetch.mockRejectedValue(new Error('offline'))
    expect(await (await w.navigate('/c/b%3Aroom')).text()).toBe(built)
  })

  it('keeps the working workspace until deferred scripts and styles are both on disk', async () => {
    const js = '/assets/Dashboard-new.js'
    const css = '/assets/Dashboard-new.css'
    const fresh = built.replace('</head>', `<meta name="offline-workspace" content="${js} ${css}"></head>`)
    let interrupted = true
    const fetch = vi.fn(async (req: { url: string }) => {
      const path = new URL(req.url).pathname
      if (path === '/') return page(fresh)
      if (path === css && interrupted) throw new Error('download interrupted')
      return assets[path === js ? entry : stylesheet].clone()
    })
    const w = worker({ cached: warmed(), fetch })
    await w.navigate('/')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(await w.cachedResponse('/__honmaru_cached_document__')).toBeUndefined()
    await w.fire('message', { data: { type: 'workspace-loaded' } })
    expect(await w.cachedResponse('/__honmaru_cached_document__')).toBeUndefined()
    fetch.mockRejectedValueOnce(new Error('offline'))
    expect(await (await w.navigate('/')).text()).toBe(built)
    interrupted = false
    await w.fire('message', { data: { type: 'workspace-loaded' } })
    fetch.mockRejectedValue(new Error('offline'))
    expect(await (await w.navigate('/')).text()).toBe(fresh)
  })

  it.each(['complete', 'private', 'changed', 'redirect', 'vary', 'missing', 'blocked', 'login', 'other'])(
    'recovers only the exact public build after a legacy room visit overwrites root (%s)', async reason => {
      const room = '/c/b%3Aroom?via=demo'
      const html = reason === 'changed' ? built + 'private query' : reason === 'login' ? '<form>Login</form>' : built
      const legacy = Object.defineProperties(page(html, reason === 'other' ? '/?secret' : room), {
        type: { value: 'basic' }, redirected: { value: reason === 'redirect' },
      })
      legacy.headers.set('x-private', 'fixture')
      if (reason === 'private') legacy.headers.set('cache-control', 'private')
      if (reason === 'vary') legacy.headers.set('vary', 'Cookie')
      const cached = warmed(legacy)
      const store = cached['honmaru-shell-v3']
      store['/index.html'] = page(built.replace(entry, '/assets/index-gone.js'), '/index.html')
      if (reason === 'missing') delete store[entry]
      if (reason === 'blocked') store['/__honmaru_reauth_required__'] = new Response('1')
      const w = worker({ cached, upgrading: true, publicIndex: built })
      const result = await w.navigate(room)
      expect(result.status).toBe(reason === 'complete' ? 200 : 503)
      if (reason === 'complete') expect(await result.text()).toBe(built)
      expect(result.url).not.toContain('via=')
      expect(result.headers.has('x-private')).toBe(false)
    },
  )

  it.each(['later', 'tampered', 'missing', 'blocked', 'recovered'])(
    'preserves a verified public build before the first offline visit (%s)', async reason => {
      const room = '/c/team?via=private'
      const legacy = Object.defineProperty(page(built, room), 'type', { value: 'basic' })
      legacy.headers.set('x-private', 'private')
      const first = worker({ cached: warmed(legacy), upgrading: true, publicIndex: built })
      await first.fire('activate', {})
      const key = '/__honmaru_verified_index__'
      const saved = await first.cachedResponse(key)
      expect(saved?.url).toBe('')
      expect(saved?.headers.has('x-private')).toBe(false)
      expect(await saved?.clone().text()).toBe(built)
      const cached = warmed(legacy)
      const store = cached['honmaru-shell-v3']
      store[key] = reason === 'tampered' ? new Response(built + 'private', { headers: saved!.headers }) : saved!
      if (reason === 'missing') delete store[entry]
      if (reason === 'blocked') store['/__honmaru_reauth_required__'] = new Response('1')
      const newer = built.replace('Honmaru AI', 'Next build')
      const next = worker({ cached, upgrading: true, publicIndex: newer,
        fetch: reason === 'recovered' ? site({ '/': newer }) : undefined })
      await next.fire('install', {})
      await next.fire('activate', {})
      const result = await next.navigate(room)
      if (reason === 'later' || reason === 'recovered') {
        expect(await result.text()).toBe(reason === 'later' ? built : newer)
      } else expect(result.status).toBe(503)
    },
  )

  const legacyRedirect = (path = '/') => Object.defineProperties(page(built, path), {
    redirected: { value: true }, type: { value: 'basic' },
  })

  it.each(['session verification', 'Dashboard CSS'])('opens the complete legacy index offline when %s fails during upgrade', async failure => {
    const js = '/assets/Dashboard-new.js'
    const css = '/assets/Dashboard-new.css'
    const fresh = built.replace('</head>', `<meta name="offline-workspace" content="${js} ${css}"></head>`)
    const cached = warmed(page(fresh))
    cached['honmaru-shell-v3']['/index.html'] = legacyRedirect()
    if (failure === 'Dashboard CSS') cached['honmaru-shell-v3'][js] = assets[entry].clone()
    const fetch = vi.fn(async () => page(fresh))
    const w = worker({ cached, fetch, upgrading: true })
    await w.fire('install', {})
    fetch.mockRejectedValue(new Error('offline'))
    const reopened = await w.navigate('/')
    expect(reopened.redirected).toBe(false)
    expect(await reopened.text()).toBe(built)
  })

  it.each(['query', 'different path', 'private', 'vary', 'wrong key', 'missing asset', 'authenticated', 'iframe'])(
    'rejects unsafe legacy redirect recovery (%s)', async reason => {
      const legacy = legacyRedirect(reason === 'query' ? '/?token=fixture' : reason === 'different path' ? '/login' : '/')
      if (reason === 'private') legacy.headers.set('cache-control', 'private')
      if (reason === 'vary') legacy.headers.set('vary', 'Cookie')
      const cached = warmed(legacy)
      if (reason !== 'wrong key') cached['honmaru-shell-v3']['/index.html'] = legacy
      if (reason === 'missing asset') delete cached['honmaru-shell-v3'][entry]
      const w = worker({ cached })
      const headers = new Headers()
      if (reason === 'authenticated') headers.set('authorization', 'Bearer fixture')
      expect((await w.startNavigation('/', { headers, destination: reason === 'iframe' ? 'iframe' : 'document' }).response).status).toBe(503)
    },
  )

  it('does not race a live redirect with a legacy index', async () => {
    vi.useFakeTimers()
    const cached = warmed(legacyRedirect())
    cached['honmaru-shell-v3']['/index.html'] = legacyRedirect()
    const origin = deferred()
    const w = worker({ cached, fetch: () => origin.response })
    const { response } = w.startNavigation('/')
    await vi.advanceTimersByTimeAsync(300)
    origin.deliver(Response.redirect('https://app.example/login'))
    expect((await response).status).toBe(302)
  })

  it('updates a complete legacy fallback on worker upgrade without waiting for another visit', async () => {
    const cached = warmed(page(built, '/c/b%3Aroom'))
    cached['honmaru-shell-v3']['/index.html'] = page(built, '/index.html')
    const fresh = built.replace(entry, '/assets/index-new.js')
    const fetch = vi.fn(async (req: { url: string }) =>
      new URL(req.url).pathname === '/' ? page(fresh) : assets[entry].clone())
    const w = worker({ cached, fetch, upgrading: true })
    await w.fire('install', {})
    fetch.mockRejectedValue(new Error('offline'))
    expect(await (await w.navigate('/')).text()).toBe(fresh)
  })

  it('keeps a complete app already on disk when installing', async () => {
    const fetch = vi.fn()
    const w = worker({ cached: warmed(), fetch })
    await w.fire('install', {})
    expect(fetch).not.toHaveBeenCalled()
    expect(await (await w.cachedResponse('/'))?.clone().text()).toBe(built)
  })

  it.each(['private HTML', 'a broken entry'])('does not publish %s on install', async failure => {
    const shell = page(built)
    if (failure === 'private HTML') shell.headers.set('cache-control', 'private, no-store')
    const w = worker({ fetch: async req => {
      const path = new URL(req.url).pathname
      if (path === '/') return shell
      return path === entry ? page('<html>Missing chunk</html>') : assets[path].clone()
    } })
    await w.fire('install', {})
    expect(await w.cachedResponse('/__honmaru_cached_document__')).toBeUndefined()
  })

  it.each([401, 403, 503])('waits for slow HTTP %s before considering the warm shell', async status => {
    vi.useFakeTimers()
    const origin = deferred()
    const w = worker({ cached: warmed(), fetch: () => origin.response })
    const { response } = w.startNavigation('/')
    await vi.advanceTimersByTimeAsync(2500)
    origin.deliver(new Response(null, { status }))
    expect((await response).status).toBe(status)
  })

  it('does not substitute a cached workspace for a delayed public login page', async () => {
    vi.useFakeTimers()
    let body!: ReadableStreamDefaultController<Uint8Array>
    const origin = page(new ReadableStream({ start(controller) {
      body = controller
      body.enqueue(new TextEncoder().encode('<!doctype html>'))
    } }))
    const w = worker({ cached: warmed(), fetch: async () => origin })
    const { response } = w.startNavigation('/')
    await vi.advanceTimersByTimeAsync(700)
    body.enqueue(new TextEncoder().encode('Please sign in'))
    body.close()
    expect(await (await response).text()).toBe('<!doctype html>Please sign in')
  })

  it.each(['session', 'stylesheet', 'damaged archive', 'fresh install'])(
    'uses the exact workspace from the new build for incomplete legacy upgrades (%s)', async failure => {
      const cached = warmed(page(built, '/c/room?org=fixture'))
      const store = cached['honmaru-shell-v3']
      store['/index.html'] = legacyRedirect()
      delete store[entry]
      store['/assets/index-previous.js'] = assets[entry].clone()
      store['/assets/index-another1.js'] = assets[entry].clone()
      const js = '/assets/Dashboard-new.js'
      const css = '/assets/Dashboard-new.css'
      const archive = JSON.stringify({ [js]: 'export default 1', [css]: '.workspace{}' })
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(archive))
      const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
      const fresh = built.replace(entry, '/assets/index-current1.js').replace('</head>',
        `<meta name="offline-workspace" content="${js} ${css}"><meta name="offline-recovery" content="${hash}"></head>`)
      const fetch = vi.fn(async (req: { url: string }) => {
        const path = new URL(req.url).pathname
        if (path === '/') return page(fresh)
        if (path === '/assets/index-current1.js') return assets[entry].clone()
        if (path === '/assets/offline-' + hash + '.json') return new Response(failure === 'damaged archive' ? archive + ' ' : archive)
        throw new Error('unavailable')
      })
      if (failure === 'stylesheet') store[js] = assets[entry].clone()
      const w = worker({ cached, fetch, upgrading: failure !== 'fresh install' })
      await w.fire('install', {})
      if (failure === 'damaged archive' || failure === 'fresh install') {
        expect(await w.cachedResponse(css)).toBeUndefined()
        expect(await w.cachedResponse('/__honmaru_cached_document__')).toBeUndefined()
        if (failure === 'fresh install') expect(fetch).toHaveBeenCalledTimes(2)
        return
      }
      expect(await (await w.cachedResponse(css))?.text()).toBe('.workspace{}')
      expect(await (await w.cachedResponse('/__honmaru_cached_document__'))?.text()).toBe(fresh)
    },
  )

  it.each([preload, stylesheet, '/startup-v2.js', '/startup-v1.css', entry])('waits for the origin when %s is missing', async path => {
    vi.useFakeTimers()
    const cached = warmed()
    delete cached['honmaru-shell-v3'][path]
    const origin = deferred()
    const w = worker({ cached, fetch: () => origin.response })
    const { response } = w.startNavigation('/')
    const answered = vi.fn()
    void response.then(answered)
    await vi.advanceTimersByTimeAsync(300)
    expect(answered).not.toHaveBeenCalled()
    origin.deliver(new Response(null, { status: 503 }))
    expect((await response).status).toBe(503)
  })

  it('can repair an evicted entry after the document origin drops', async () => {
    const cached = warmed()
    delete cached['honmaru-shell-v3'][entry]
    const w = worker({ cached, fetch: async req => {
      if (new URL(req.url).pathname === entry) return assets[entry].clone()
      throw new Error('The document origin dropped the request')
    } })
    expect(await (await w.startNavigation('/').response).text()).toBe(built)
    expect((await w.cachedResponse(entry))?.headers.get('content-type')).toBe('text/javascript')
  })

  it.each([
    { path: '/?lang=en' }, { path: '/?' }, { path: '/privacy' }, { path: '/auth/callback' },
    { destination: 'iframe' }, { destination: 'frame' },
    { cache: 'reload' }, { cache: 'no-cache' }, { headers: new Headers({ authorization: 'Bearer fixture' }) },
    { headers: new Headers({ 'x-session-token': 'fixture' }) },
  ])('allows navigation to finish at the origin for %o', async ({ path = '/', ...options }) => {
    vi.useFakeTimers()
    const origin = deferred()
    const w = worker({ cached: warmed(), fetch: () => origin.response })
    const { response } = w.startNavigation(path, options)
    const answered = vi.fn()
    void response.then(answered)
    await vi.advanceTimersByTimeAsync(300)
    expect(answered).not.toHaveBeenCalled()
    origin.deliver(Response.redirect('https://app.example/elsewhere'))
    expect((await response).status).toBe(302)
  })

  it.each([new Response(null, { status: 503 }), Response.redirect('https://app.example/elsewhere')])(
    'passes through an immediate $status from the app origin',
    async origin => {
      const w = worker({ cached: warmed(), fetch: async () => origin })
      expect(await w.startNavigation('/').response).toBe(origin)
    },
  )

  it('honors a slow login redirect on the first and subsequent launches', async () => {
    vi.useFakeTimers()
    const redirect = Object.defineProperties(new Response(), {
      type: { value: 'opaqueredirect' }, status: { value: 0 },
    })
    const w = worker({
      cached: warmed(),
      fetch: () => new Promise(resolve => setTimeout(() => resolve(redirect), 500)),
    })
    const first = w.startNavigation('/')
    await vi.advanceTimersByTimeAsync(500)
    expect(await first.response).toBe(redirect)
    await first.work

    const next = w.startNavigation('/')
    await vi.advanceTimersByTimeAsync(500)
    expect(await next.response).toBe(redirect)
    await next.work
  })

  it.each([200, 302, 401, 403])('keeps waiting online for a late HTTP %s instead of opening a workspace', async status => {
    vi.useFakeTimers()
    const origin = deferred()
    const fetch = vi.fn(() => origin.response)
    const w = worker({ online: true, cached: warmed(), fetch })
    const { response } = w.startNavigation('/')
    expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ cache: 'no-store' }))
    const answered = vi.fn()
    void response.then(answered)
    await vi.advanceTimersByTimeAsync(8550)
    expect(answered).not.toHaveBeenCalled()
    const login = status === 302 ? Response.redirect('https://app.example/login') :
      new Response('Sign in', { status, headers: { 'content-type': 'text/html' } })
    origin.deliver(login)
    expect(await response).toBe(login)
  })

  it.each(['/', '/c/room?org=fixture', '/privacy.html'])(
    'recovers %s on a rejected fetch even when the browser reports online', async path => {
      const cached = warmed()
      cached['honmaru-shell-v3']['/privacy.html'] = page(privacyHtml, '/privacy.html')
      const w = worker({ online: true, cached, fetch: async () => { throw new TypeError('connection reset') } })
      expect(await (await w.navigate(path)).text()).toBe(path === '/privacy.html' ? privacyHtml : built)
    },
  )

  it.each([
    { path: '/auth/callback' }, { path: '/support' }, { path: '/', destination: 'iframe' },
    { path: '/', headers: new Headers({ authorization: 'Bearer fixture' }) },
    { path: '/', headers: new Headers({ 'x-session-token': 'fixture' }) },
  ])('does not recover the workspace after a failed protected or unrelated request %o', async ({ path, ...options }) => {
    const w = worker({ online: true, cached: warmed(), fetch: async () => { throw new TypeError('connection reset') } })
    expect((await w.startNavigation(path, options).response).status).toBe(503)
  })

  it('offers retry at the online deadline without exposing the cached workspace', async () => {
    vi.useFakeTimers()
    const w = worker({ online: true, cached: warmed(), fetch: (_req, options) => new Promise((_resolve, reject) => {
      options?.signal.addEventListener('abort', () => reject(options.signal.reason))
    }) })
    const { response } = w.startNavigation('/')
    const answered = vi.fn()
    void response.then(answered)
    await vi.advanceTimersByTimeAsync(10000)
    expect(answered).toHaveBeenCalledTimes(1)
    expect((await response).status).toBe(503)
  })

  it('offers retry if an online response breaks before the app marker', async () => {
    const w = worker({ online: true, cached: warmed(), fetch: async () =>
      page(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(indexHtml.slice(0, 18)))
        controller.error(new Error('truncated response'))
      } })) })
    expect((await w.startNavigation('/').response).status).toBe(503)
  })

  it.each(['private', 'public', 'redirect', '401', '403'])(
    'blocks replay after %s until a new client validates its session, including across restarts', async kind => {
      const challenge = kind === 'redirect' ? Response.redirect('https://app.example/login')
        : kind === '401' || kind === '403' ? new Response('Denied', { status: Number(kind) }) : page('Sign in')
      if (kind === 'private') challenge.headers.set('cache-control', 'private, no-store')
      const old = deferred()
      const fetch = vi.fn().mockReturnValueOnce(old.response).mockResolvedValueOnce(challenge)
        .mockRejectedValue(new TypeError('connection lost'))
      const w = worker({ online: true, cached: warmed(), fetch })
      const confirmed = (id: string) => ({ source: { id, type: 'window' }, data: { type: 'session-validated' } })
      const stale = w.startNavigation('/', { resultingClientId: 'old' })
      expect(await w.navigate('/')).toBe(challenge)
      old.deliver(page(built))
      await stale.work
      await w.fire('message', confirmed('old'))
      fetch.mockResolvedValueOnce(page(built))
      await w.fire('message', { data: { type: 'workspace-loaded' } })
      expect((await w.navigate('/')).status).toBe(503)
      const cached = warmed()
      const key = '/__honmaru_reauth_required__'
      const marker = await w.cachedResponse(key)
      expect(await marker?.clone().text()).toBe('')
      cached['honmaru-shell-v3'][key] = marker!
      const restarted = worker({ cached, fetch })
      expect((await restarted.navigate('/c/room')).status).toBe(503)
      fetch.mockResolvedValueOnce(page(built))
      const path = kind === '401' ? '/c/room?org=fixture' : '/'
      await restarted.startNavigation(path, { resultingClientId: 'new' }).work
      await restarted.fire('message', confirmed('old'))
      expect((await restarted.navigate('/')).status).toBe(503)
      cached['honmaru-shell-v3'][key] = (await restarted.cachedResponse(key))!
      const resumed = worker({ cached, fetch })
      await resumed.fire('message', confirmed('new'))
      expect(await (await resumed.navigate('/')).text()).toBe(built)
    },
  )

  it('ignores validation queued before a second challenge or a worker restart', async () => {
    const cached = warmed()
    const key = '/__honmaru_reauth_required__'
    cached['honmaru-shell-v3'][key] = new Response(null)
    const fetch = vi.fn().mockResolvedValueOnce(page(built)).mockResolvedValueOnce(new Response('Denied', { status: 403 }))
      .mockRejectedValue(new TypeError('connection lost'))
    const w = worker({ cached, fetch })
    await w.startNavigation('/', { resultingClientId: 'previous' }).work
    await w.navigate('/')
    cached['honmaru-shell-v3'][key] = (await w.cachedResponse(key))!
    for (const client of [w, worker({ cached, fetch })]) {
      await client.fire('message', { source: { id: 'previous', type: 'window' }, data: { type: 'session-validated' } })
      expect((await client.navigate('/')).status).toBe(503)
    }
  })

  it('bounds persisted navigation IDs and omits room URLs and credentials', async () => {
    const cached = warmed()
    const key = '/__honmaru_reauth_required__'
    cached['honmaru-shell-v3'][key] = new Response(null)
    const w = worker({ cached, fetch: async () => page(built) })
    for (let i = 0; i < 66; i++) {
      await w.startNavigation('/c/room?token=private', { resultingClientId: 'client-' + i }).work
    }
    const marker = await w.cachedResponse(key)
    expect(await marker?.clone().json()).toEqual(Array.from({ length: 64 }, (_, i) => 'client-' + (i + 2)))
  })

  it('rechecks access when a different tab is denied during an offline cache read', async () => {
    let release!: () => void
    let started!: () => void
    const reading = new Promise<void>(resolve => { started = resolve })
    const pending = new Promise<void>(resolve => { release = resolve })
    const fetch = vi.fn().mockRejectedValueOnce(new TypeError('connection lost'))
      .mockResolvedValueOnce(new Response('Denied', { status: 403 }))
    const w = worker({ online: true, cached: warmed(), fetch, beforeCacheMatch: path => {
      if (path === entry) {
        started()
        return pending
      }
    } })
    const older = w.startNavigation('/')
    await reading
    await w.navigate('/c/room')
    release()
    expect((await older.response).status).toBe(503)
  })

  it('keeps offline launch and waits for the document deadline without headers', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(() => new Promise<Response>(() => {}))
    const w = worker({ cached: warmed(), fetch })
    expect((await w.startNavigation('/').response).status).toBe(200)
    const stalled = w.startNavigation('/')
    const answered = vi.fn()
    void stalled.response.then(answered)
    await vi.advanceTimersByTimeAsync(7999)
    expect(answered).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect((await stalled.response).status).toBe(200)
  })

  it.each([false, true])('races only a stalled public body and keeps refreshing (prior frame redirect: %s)', async frame => {
    vi.useFakeTimers()
    let body!: ReadableStreamDefaultController
    const origin = new Response(new ReadableStream({ start: controller => { body = controller; controller.enqueue(new TextEncoder().encode(indexHtml.slice(0, 128))) } }), { headers: { 'content-type': 'text/html' } })
    const w = worker({ cached: warmed(), fetch: async req =>
      req.url.endsWith('/frame') ? Response.redirect('https://app.example/login') : origin })
    if (frame) expect((await w.startNavigation('/frame', { destination: 'iframe' }).response).status).toBe(302)
    const { response, work } = w.startNavigation('/')
    const answered = vi.fn()
    void response.then(answered)
    await vi.advanceTimersByTimeAsync(179)
    expect(answered).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(21)
    expect(await (await response).text()).toBe(built)
    body.close()
    await work
  })

  it.each([['cache-control', 'private'], ['vary', 'Cookie']])(
    'does not adopt an app-shaped personalized navigation with %s: %s',
    async (name, value) => {
      const personal = page(built.replace('<html', '<html data-personal'))
      personal.headers.set(name, value)
      const fetch = vi.fn().mockResolvedValueOnce(personal).mockRejectedValue(new Error('offline'))
      const w = worker({ cached: warmed(), fetch })
      const { response, work } = w.startNavigation('/')
      expect(await response).toBe(personal)
      await work
      expect((await w.startNavigation('/').response).status).toBe(503)
    },
  )

  it('does not answer an explicitly aborted navigation with the cached app', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const w = worker({ cached: warmed(), fetch: (_req, options?: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      options?.signal.addEventListener('abort', () => reject(options.signal.reason))
    }) })
    const { response } = w.startNavigation('/', { signal: controller.signal })
    const rejected = expect(response).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await rejected
  })

  it('keeps the previous shell when a refresh points at an unavailable chunk', async () => {
    const fresh = built.replace(entry, '/assets/index-new.js')
    const cached = { 'honmaru-shell-v3': { ...assets, '/__honmaru_cached_document__': page(built) } }
    const w = worker({
      cached,
      fetch: async req => {
        if (new URL(req.url).pathname === '/') return page(fresh)
        return page('<html>Missing chunk</html>')
      },
    })
    const { response, work } = w.startNavigation('/')
    expect(await (await response).text()).toBe(fresh)
    await work
    const saved = await w.cachedResponse('/__honmaru_cached_document__')
    expect(await saved?.clone().text()).toBe(built)
  })

  it('keeps the newer shell when an older tab finishes later', async () => {
    const old = deferred()
    const fresh = built.replace('<head>', '<head data-new>')
    const fetch = vi.fn().mockImplementationOnce(() => old.response).mockImplementationOnce(async () => page(fresh))
      .mockRejectedValue(new Error('offline'))
    const w = worker({ cached: warmed(), fetch })
    const first = w.startNavigation('/')
    const second = w.startNavigation('/')
    expect(await (await second.response).text()).toBe(fresh)
    await second.work
    old.deliver(page(built))
    await first.response
    await first.work
    expect(await (await w.startNavigation('/').response).text()).toBe(fresh)
  })

  it.each(['server error', 'interrupted document'])('publishes a complete rollback after a concurrent %s', async failure => {
    const rollback = built.replace(entry, '/assets/index-rollback.js')
    const asset = deferred()
    let markRequested!: () => void
    let dropBody!: () => void
    const requested = new Promise<void>(resolve => { markRequested = resolve })
    let documents = 0
    const w = worker({
      cached: { 'honmaru-shell-v3': { ...assets, '/__honmaru_cached_document__': page(built) } },
      fetch: async req => {
        if (new URL(req.url).pathname === '/') {
          if (documents++ === 0) return page(rollback)
          if (failure === 'server error') return new Response(null, { status: 503 })
          return page(new ReadableStream({
            start(controller) { dropBody = () => controller.error(new Error('connection dropped')) },
          }))
        }
        markRequested()
        return asset.response
      },
    })

    const first = w.startNavigation('/', { cache: 'reload' })
    await requested
    const unavailable = w.startNavigation('/', { cache: 'reload' })
    expect((await unavailable.response).status).toBe(failure === 'server error' ? 503 : 200)
    if (failure === 'interrupted document') dropBody()
    await unavailable.work
    asset.deliver(assets[entry].clone())
    await first.work
    expect(await (await w.cachedResponse('/__honmaru_cached_document__'))?.clone().text()).toBe(rollback)
  })

  it('uses the shell published while a warm launch was checking the previous files', async () => {
    vi.useFakeTimers()
    let markReading!: () => void
    let finishOldRead!: () => void
    const reading = new Promise<void>(resolve => { markReading = resolve })
    const held = new Promise<void>(resolve => { finishOldRead = resolve })
    const fresh = built.replace(entry, '/assets/index-new.js')
    const fetch = vi.fn().mockImplementationOnce(async () =>
      new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(indexHtml.slice(0, 128))) } }), { headers: { 'content-type': 'text/html' } }))
      .mockImplementation(async (request: { url: string }) =>
        new URL(request.url).pathname === '/' ? page(fresh) : assets[entry].clone())
    const w = worker({
      cached: { 'honmaru-shell-v3': { ...assets, '/__honmaru_cached_document__': page(built) } },
      fetch,
      beforeCacheMatch: path => {
        if (path === entry) {
          markReading()
          return held
        }
      },
    })

    const warmLaunch = w.startNavigation('/')
    await vi.advanceTimersByTimeAsync(200)
    await reading
    await w.startNavigation('/', { cache: 'reload' }).work
    finishOldRead()
    expect(await (await warmLaunch.response).text()).toBe(fresh)
  })

  it('uses the saved shell when the network never answers', async () => {
    vi.useFakeTimers()
    const request = vi.fn((_req: { url: string }, _options?: { signal: AbortSignal }) => new Promise<Response>(() => {}))
    const w = worker({ cached: warmed(), fetch: request })
    let finished = false
    const result = w.navigate('/c/example').then(res => { finished = true; return res })
    await vi.advanceTimersByTimeAsync(7999)
    expect(finished).toBe(false)
    await vi.advanceTimersByTimeAsync(2)
    expect(await (await result).text()).toBe(built)
    expect(request.mock.calls[0][1]?.signal.aborted).toBe(true)
  })
  it('offers a retry page when no saved shell exists and the network stalls', async () => {
    vi.useFakeTimers()
    const w = worker({ fetch: () => new Promise(() => {}) })
    const result = w.navigate('/')
    await vi.advanceTimersByTimeAsync(8001)
    const response = await result
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.text()).toContain('再試行 / Try again')
    expect(await w.cachedResponse('/')).toBeUndefined()
  })

  it('is kept from the app, and is what an offline open shows — on a deep link too', async () => {
    const w = worker({ cached: { 'honmaru-shell-v3': assets }, fetch: site({ '/': built }) })
    await w.navigate('/')
    expect(await (await w.navigate('/c/b%3Akitchen')).text()).toBe(built)
  })

  it('is never replaced by the privacy, support or account-deletion page', async () => {
    const info = { '/privacy.html': privacyHtml, '/privacy': privacyHtml, '/support': supportHtml, '/delete-account.html': deleteAccountHtml }
    const w = worker({ cached: { 'honmaru-shell-v3': assets }, fetch: site({ '/': built, ...info }) })
    await w.navigate('/')
    for (const path of Object.keys(info)) await w.navigate(path)
    expect(await (await w.cachedResponse('/__honmaru_cached_document__'))?.clone().text()).toBe(built)
    const offline = worker({ cached: { 'honmaru-shell-v3': { ...assets, '/': page(built), '/privacy': page(privacyHtml) } } })
    expect(await (await offline.navigate('/')).text()).toBe(built)
    expect(await (await offline.navigate('/privacy')).text()).toBe(privacyHtml)
  })

  it('is not replaced by an error page or a redirect', async () => {
    const w = worker({
      cached: { 'honmaru-shell-v3': { ...assets, '/__honmaru_cached_document__': page(built) } },
      fetch: async (req) => {
        if (new URL(req.url).pathname === '/') return new Response('<div id="root"></div>', { status: 503 })
        const res = page(built + ' elsewhere')
        Object.defineProperty(res, 'redirected', { value: true })
        return res
      },
    })
    await w.navigate('/')
    await w.navigate('/index.html')
    expect(await (await w.cachedResponse('/__honmaru_cached_document__'))?.clone().text()).toBe(built)
  })
})


describe('asset cache content validation', () => {
 it.each(['authorization', 'x-session-token'])('leaves same-origin account reads with %s to the network', async header => {
   const w = worker({ cached: { 'honmaru-shell-v3': { '/me': new Response('old account') } } })
   const { response } = w.dispatchFetch('/me', { mode: 'cors', headers: new Headers({ [header]: 'new-session' }) })
   expect(response).toBeUndefined()
 })
 it('does not retain HTML fallbacks under a missing JavaScript asset', async () => {
   const fetch = vi.fn().mockResolvedValue(new Response('<html>fallback</html>', {headers:{'content-type':'text/html'}}))
   const w = worker({fetch})
   await w.navigate('/assets/Screen-old.js', 'cors')
   await w.navigate('/assets/Screen-old.js', 'cors')
   expect(fetch).toHaveBeenCalledTimes(2)
 })
 it('repairs an existing invalid asset entry and then reuses valid JavaScript', async () => {
   const path = '/assets/Screen-current.js'
   const fetch = vi.fn().mockImplementation(async () => new Response('export default 1', {headers:{'content-type':'text/javascript; charset=utf-8'}}))
   const w = worker({fetch,cached:{'honmaru-shell-v3':{[path]:new Response('<html>fallback</html>',{headers:{'content-type':'text/html'}})}}})
   expect(await (await w.navigate(path,'cors')).clone().text()).toBe('export default 1')
   await w.navigate(path,'cors')
   expect(fetch).toHaveBeenCalledTimes(1)
 })
})
