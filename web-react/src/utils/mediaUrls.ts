// A file's address, kept fresh. A file is kept by its id; its address is
// signed for a while (on the media origin, ten to twenty minutes) and says
// until when (`expiresAt`). Shortly before it runs out — or when the browser
// says it no longer opens — new addresses are asked for, many at once
// (POST /media/urls), and every place that shows the file takes them up.
//
// Asking can fail: offline, or the server down for a moment. A file whose
// address could not be renewed is asked for again, waiting twice as long
// each time up to five minutes, and at once when the browser is back online
// or the page is looked at again — for as long as something shows it. One
// the server answers without (not the reader's to see any more, or gone) is
// not asked for again until a newer address for it comes another way.

import { useEffect, useReducer } from 'react'
import type { FileRef } from '../types/card'

/// An address as the browser fetches it: the media origin's are whole,
/// the API's own /files ones are relative to it.
export const fileSrc = (base: string, url: string) => (/^https?:\/\//.test(url) ? url : `${base}${url}`)

interface Fresh { url: string; expiresAt: number }
export interface PhotoAddress { src?: string; expiresAt: number; cacheable: boolean; denied: boolean }
export interface FilePreviewAccess { reader: number; currentUrl: () => string | undefined }
const fresh = new Map<string, Fresh>()
const listeners = new Set<() => void>()
let api: { httpBase: string; orgId: string; sessionToken: string } | null = null
let scope = 0
let sessionRejected = false
let queued = new Map<string, number>()
let timer: ReturnType<typeof setTimeout> | null = null
const asked = new Map<string, number>()
/// Files whose renewal failed: how many times running, and when to ask again.
const failed = new Map<string, { times: number; at: number }>()
/// Files the server would not renew, by the expiry of the refused address.
const refused = new Map<string, number>()

// Photo bytes are immutable by file id. Keep them in memory for this reader
// only. The current signed address still decides whether they may be shown.
const photos = new Map<string, Blob>()
const loading = new Map<string, { src: string; request: Promise<Blob | null> }>()
const PHOTO_CACHE_BYTES = 64 * 1024 * 1024
let photoBytes = 0

function forgetPhoto(id: string) {
  photoBytes -= photos.get(id)?.size || 0
  photos.delete(id)
  loading.delete(id)
}

export function loadChatPhoto(id: string, src: string, expiresAt: number, reader: number): Promise<Blob | null> {
  if (!api || scope !== reader || expiresAt <= Math.max(Date.now(), refused.get(id) || 0)) return Promise.resolve(null)
  const saved = photos.get(id)
  if (saved) {
    photos.delete(id)
    photos.set(id, saved)
    return Promise.resolve(saved)
  }
  const pending = loading.get(id)
  if (pending) return pending.src === src ? pending.request
    : pending.request.then((photo) => photo || loadChatPhoto(id, src, expiresAt, reader))
  const request = fetch(src, { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' })
    .then((res) => res.ok ? res.blob() : null)
    .catch(() => null)
    .then((photo) => {
      if (loading.get(id)?.request !== request) return null
      loading.delete(id)
      if (photo && photo.size <= PHOTO_CACHE_BYTES) {
        photos.set(id, photo)
        photoBytes += photo.size
        for (const oldest of photos.keys()) {
          if (photoBytes <= PHOTO_CACHE_BYTES && photos.size <= 128) break
          forgetPhoto(oldest)
        }
      }
      return photo
    })
  loading.set(id, { src, request })
  return request
}

/// Who asks for new addresses: the workspace open now.
export function configureMediaUrls(next: { httpBase: string; orgId: string; sessionToken: string } | null) {
  if (api?.orgId === next?.orgId && api?.sessionToken === next?.sessionToken && api?.httpBase === next?.httpBase) return
  fresh.clear(); failed.clear(); refused.clear(); asked.clear(); queued.clear()
  if (timer) clearTimeout(timer)
  timer = null
  api = next
  if (next) sessionRejected = false
  scope += 1
  photos.clear(); loading.clear(); photoBytes = 0
  for (const fn of listeners) fn()
}

/// How early to renew: a minute before it runs out.
const EARLY = 60_000
/// How long to wait after a renewal fails: ten seconds, doubling, up to five minutes.
const retryAfter = (times: number) => Math.min(10_000 * 2 ** (times - 1), 300_000)

async function flush() {
  timer = null
  const batch = queued
  const ids = [...batch.keys()]
  queued = new Map()
  if (!api || !ids.length) return
  const current = api
  for (let start = 0; start < ids.length; start += 100) {
    if (api !== current) return
    const chunk = ids.slice(start, start + 100)
    const res = await fetch(`${current.httpBase}/media/urls`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-session-token': current.sessionToken },
      body: JSON.stringify({ orgId: current.orgId, ids: chunk }),
    }).catch(() => null)
    const data = res?.ok || res?.status === 401 ? await res.json().catch(() => null) : null
    // An account or workspace change must not take up the previous reader's result.
    if (api !== current) return
    if (res?.status === 401) {
      // Reauthentication and SSO challenges have their own handling in authGuard.
      const rejected = data?.code === 'session-policy' || (!data?.code && data?.message === 'Please sign in.')
      if (rejected) {
        sessionRejected = true
        configureMediaUrls(null)
        if (data?.code !== 'session-policy' && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('honmaru:session-rejected', {
            detail: { base: current.httpBase, orgId: current.orgId },
          }))
        }
        return
      }
    }
    const files = (res?.ok && data?.files || {}) as Record<string, Fresh>
    for (const id of chunk) {
      const f = files[id]
      if (f?.url) {
        fresh.set(id, { url: f.url, expiresAt: Number(f.expiresAt) || 0 })
        failed.delete(id); refused.delete(id)
      }
      else if ((res?.ok && data) || res?.status === 403 || res?.status === 404) {
        failed.delete(id); refused.set(id, batch.get(id) || Date.now() + EARLY); forgetPhoto(id)
      }
      else {
        const times = (failed.get(id)?.times || 0) + 1
        const retryAt = Math.max(Date.now() + retryAfter(times), (asked.get(id) || 0) + 10_001)
        failed.set(id, { times, at: retryAt })
      }
    }
    for (const fn of listeners) fn()
  }
}

/// Back online, or the page looked at again: what failed is asked for now
/// (or once the ten seconds between asks for one file are up).
export function retryFailed() {
  if (!failed.size) return
  for (const [id, f] of failed) failed.set(id, { ...f, at: (asked.get(id) || 0) + 10_000 })
  for (const fn of listeners) fn()
}
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('online', retryFailed)
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') retryFailed() })
}

/// Ask for a new address for this file, with others asked for about now.
/// Not more than once in ten seconds for the same file.
export function renew(id: string, expiresAt = 0) {
  if (!/^f_[0-9a-f]{24}$/.test(id)) return
  const last = asked.get(id) || 0
  if (Date.now() - last < 10_000) return
  asked.set(id, Date.now())
  queued.set(id, expiresAt)
  if (!timer) timer = setTimeout(() => { void flush() }, 50)
}

/// The best address known for a file: the one it came with, or a newer one.
export function addressOf(file: FileRef): Fresh {
  const own = { url: file.url, expiresAt: file.expiresAt || 0 }
  const got = fresh.get(file.id)
  return got && got.expiresAt > own.expiresAt ? got : own
}

function addressDenied(file: FileRef) {
  const no = refused.get(file.id)
  return no !== undefined && addressOf(file).expiresAt <= no
}

/// When to ask for a new address for a file (ms), or null when not to: it
/// has none that runs out, or the server would not renew the one it has.
/// One whose renewal failed waits its turn to be tried again.
export function renewalAt(file: FileRef): number | null {
  const { expiresAt } = addressOf(file)
  if (!expiresAt || sessionRejected) return null
  if (addressDenied(file)) return null
  return Math.max(expiresAt - EARLY, failed.get(file.id)?.at || 0)
}

/// For a set of files: the address to show each by, renewed before it runs
/// out, and a handler for when one will not open.
export function useFileUrls(base: string, files: FileRef[] | undefined) {
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    listeners.add(redraw)
    return () => { listeners.delete(redraw) }
  }, [])
  const list = files || []
  const soonest = list.reduce((min, f) => {
    const at = renewalAt(f)
    return at !== null && at < min ? at : min
  }, Infinity)
  useEffect(() => {
    if (!Number.isFinite(soonest)) return
    const due = soonest - Date.now()
    const go = () => { for (const f of list) { const at = renewalAt(f); if (at !== null && at <= Date.now()) renew(f.id, addressOf(f).expiresAt) } }
    if (due <= 0) { go(); return }
    const t = setTimeout(go, Math.min(due, 2 ** 31 - 1))
    return () => clearTimeout(t)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [soonest, list.map((f) => f.id).join(',')])
  // If renewal fails, stop displaying cached bytes when the old lease ends.
  const expires = list.reduce((min, f) => {
    const at = addressOf(f).expiresAt
    return at > Date.now() && !addressDenied(f) ? Math.min(min, at) : min
  }, Infinity)
  useEffect(() => {
    if (!Number.isFinite(expires)) return
    const timer = setTimeout(redraw, Math.min(Math.max(0, expires - Date.now()), 2 ** 31 - 1))
    return () => clearTimeout(timer)
  }, [expires])
  const reader = scope
  return {
    photoScope: reader,
    preview: (f: FileRef): FilePreviewAccess => ({
      reader,
      // Check the lease again for each lazy read, including reads already in flight.
      currentUrl: () => {
        if (scope !== reader || sessionRejected || addressDenied(f)) return
        const current = addressOf(f)
        if (!current.expiresAt || current.expiresAt > Date.now()) return fileSrc(base, current.url)
      },
    }),
    photo: (f: FileRef): PhotoAddress => {
      const current = addressOf(f)
      const denied = sessionRejected || addressDenied(f)
      const allowed = !denied && (!current.expiresAt || current.expiresAt > Date.now())
      return { denied, src: allowed ? fileSrc(base, current.url) : undefined, expiresAt: current.expiresAt, cacheable: Boolean(api?.httpBase === base && current.expiresAt) }
    },
    src: (f: FileRef) => fileSrc(base, addressOf(f).url),
    /// It would not open: perhaps its address ran out while hidden.
    stale: (f: FileRef) => renew(f.id, addressOf(f).expiresAt),
  }
}

/// A recording's address and until when it opens (ms; null for one that
/// does not run out).
export interface RecordingSource { url: string; expiresAt: number | null }

/// Where to play a Jam's recording from: an address signed for whoever is
/// looking (POST /channels/jam/audio-url), good for minutes, so a player
/// left open asks again. `denied` when it is not this reader's to hear, or
/// gone; null when the asking failed (offline, the server down for a
/// moment) and may be tried again. A recording from before, which is not
/// signed, plays from its link as it is.
export async function recordingSource(link: string): Promise<RecordingSource | 'denied' | null> {
  const id = link.split('/').pop() || ''
  if (!api) return { url: link, expiresAt: null }
  const res = await fetch(`${api.httpBase}/channels/jam/audio-url`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-session-token': api.sessionToken },
    body: JSON.stringify({ orgId: api.orgId, id }),
  }).catch(() => null)
  if (res && (res.status === 403 || res.status === 404)) return 'denied'
  const data = res?.ok ? await res.json().catch(() => null) : null
  return typeof data?.url === 'string' ? { url: data.url, expiresAt: Number(data.expiresAt) || null } : null
}

/// Where to play a Jam's recording from, as an address alone: its link
/// when no signed one could be had.
export async function recordingAddress(link: string): Promise<string> {
  const source = await recordingSource(link)
  return source && source !== 'denied' ? source.url : link
}
