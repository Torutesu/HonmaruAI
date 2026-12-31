// Who is signed in, kept in the Keychain / Keystore (expo-secure-store), and
// the one API client every screen uses (packages/core). Signing in registers
// this phone for push; signing out forgets it (lib/push.ts).
//
// Only the server saying the session is over signs anyone out. A phone just
// restarted often has no network yet when the app opens; that used to read as
// a dead session and asked for a sign-in every time. Now the app stays signed
// in where it was, and looks again until the server answers.

import Constants from 'expo-constants'
import * as SecureStore from 'expo-secure-store'
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { AppState } from 'react-native'
import { Api, sessionEnded } from '@honmaru/core'
import type { Me } from '@honmaru/protocol'
import { registerForPush, unregisterPush, watchPushToken } from './push'
import { clearDrafts } from './drafts'

const TOKEN_KEY = 'honmaru.session'
// Empty is never a credential. A restart must finish clearing the denied
// account's drafts before another account can open Earlier workspace chat.
const CLEANUP_PENDING = ''
const ORG_KEY = 'honmaru.org'
/// How long to wait before looking again when the server could not be
/// reached: soon at first, then once a minute.
const RETRY_MS = [3000, 10000, 30000, 60000]
/// A request with no network can hang for a minute or more; past this it
/// counts as not reachable, and is tried again later.
const ME_TIMEOUT_MS = 15000

// The API can return null for an empty or truncated 200 response. Validate
// the identity and workspace fields before either request can win.
function profileFromResponse(who: Me): Me {
  const validId = (id: unknown) => typeof id === 'string' && id.trim().length > 0
  const text = (value: unknown) => value == null || typeof value === 'string'
  const validWorkspace = (org: NonNullable<Me['orgs']>[number]) =>
    validId(org?.id) && text(org.name) && text(org.icon) &&
    (org.memberCount == null || typeof org.memberCount === 'number')
  if (!validId(who?.userId) || (who.orgId !== null && !validId(who.orgId)) ||
      !text(who.locale) || !text(who.login) || !text(who.name) || !text(who.handle) || !text(who.avatarUrl) ||
      (who.orgs !== undefined && (!Array.isArray(who.orgs) || !who.orgs.every(validWorkspace)))) {
    throw new Error('Invalid profile response')
  }
  return who
}

// A profile can open the app immediately, but a denial from the other
// request is still authoritative for this same confirmation.
function checkProfile(api: Api, onOriginalFailure: () => void, onLateDenial: () => void) {
  let wakeTimer: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout>
  let cancel!: (signingOut: boolean) => void
  let resume!: () => void
  const result = new Promise<Me>((resolve, reject) => {
    let pending = 1
    let observeDenials = false
    const send = (original: boolean) => {
      api.me().then(profileFromResponse).then(who => {
        observeDenials = true
        resolve(who)
      }, error => {
        if (observeDenials) {
          if (sessionEnded(error)) onLateDenial()
          return
        }
        pending--
        if (sessionEnded(error) || pending === 0) reject(error)
        else if (original) onOriginalFailure()
      })
    }
    cancel = signingOut => {
      observeDenials = signingOut
      reject(new Error('Session changed'))
    }
    resume = () => {
      // Most near-complete requests finish without a second network call.
      if (wakeTimer !== undefined) return
      pending++
      wakeTimer = setTimeout(() => send(false), 100)
    }
    deadline = setTimeout(() => reject(new Error('timed out')), ME_TIMEOUT_MS)
    send(true)
  }).finally(() => {
    clearTimeout(deadline)
    clearTimeout(wakeTimer)
  })
  return { result, resume, cancel }
}

export const API_BASE: string = (Constants.expoConfig?.extra as { apiBase?: string } | undefined)?.apiBase
  || 'https://tiktokforwork.torubj0904.workers.dev'

interface SessionValue {
  ready: boolean
  api: Api
  token: string | null
  me: Me | null
  orgId: string | null
  /// `orgId`: where to land — the workspace an invitation just let them into.
  signIn: (token: string, orgId?: string | null) => Promise<void>
  signOut: () => Promise<void>
  chooseOrg: (orgId: string) => Promise<void>
}

const SessionContext = createContext<SessionValue | null>(null)

// Keep the request-time credential behind a stable client, outside render.
function createSessionClient() {
  let currentToken: string | null = null
  return {
    api: new Api({ base: API_BASE, token: () => currentToken }),
    getToken: () => currentToken,
    setToken: (next: string | null) => { currentToken = next },
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [client] = useState(createSessionClient)
  const api = client.api
  const [ready, setReady] = useState(false)
  const deniedCleanup = useRef<Promise<void> | 'retry' | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [me, setMe] = useState<Me | null>(null)
  const [orgId, setOrgId] = useState<string | null>(null)

  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const retries = useRef(0)
  const generation = useRef(0)
  const manualCleanup = useRef<Promise<void> | 'retry' | null>(null)
  // A logout invalidates successful responses immediately. Denials remain
  // applicable to this account through failed logout and recovery retries.
  const activeSession = useRef<{ signingOut: boolean; denied: boolean } | null>(null)
  const check = useRef<ReturnType<typeof checkProfile> | null>(null)
  const stopRetrying = useCallback((session: typeof activeSession.current = null) => {
    generation.current++
    activeSession.current = session
    check.current?.cancel(!!session?.signingOut)
    check.current = null
    if (retryTimer.current) clearTimeout(retryTimer.current)
    retryTimer.current = null
    return generation.current
  }, [])

  const clearDeniedDrafts = useCallback(() => {
    if (deniedCleanup.current && deniedCleanup.current !== 'retry') return deniedCleanup.current
    const cleanup = async () => {
      // If marking fails, leave the old credential until drafts are gone.
      // A failed clear must keep the marker for the next launch or sign-in.
      await SecureStore.setItemAsync(TOKEN_KEY, CLEANUP_PENDING).catch(() => {})
      await clearDrafts()
      await SecureStore.deleteItemAsync(TOKEN_KEY)
    }
    deniedCleanup.current = cleanup().then(() => {
      deniedCleanup.current = null
    }, error => {
      deniedCleanup.current = 'retry'
      throw error
    })
    return deniedCleanup.current
  }, [])

  const finishDeniedSession = useCallback(async () => {
    stopRetrying()
    manualCleanup.current = null
    client.setToken(null)
    setReady(false)
    setToken(null)
    setMe(null)
    setOrgId(null)
    // Slow storage must not leave the router blank. Showing the form does
    // not let a replacement credential bypass unfinished cleanup.
    const reveal = setTimeout(() => setReady(true), 250)
    try {
      await clearDeniedDrafts()
    } finally {
      clearTimeout(reveal)
      setReady(true)
    }
  }, [client, stopRetrying, clearDeniedDrafts])

  const load = useCallback(async function loadSession(
    next: string | null, session = { signingOut: false, denied: false },
  ) {
    const scope = stopRetrying(next ? session : null)
    client.setToken(next)
    setToken(next)
    if (!next) { setMe(null); return }
    const stored = await SecureStore.getItemAsync(ORG_KEY)
    const current = () => scope === generation.current && client.getToken() === next
    if (!current()) return
    // Keep the original backoff even if the foreground request never answers.
    // Either request can still confirm or deny before the retry fires.
    const scheduleRetry = () => {
      if (!current() || retryTimer.current !== null) return
      setOrgId((value) => value || stored)
      const wait = RETRY_MS[Math.min(retries.current, RETRY_MS.length - 1)]
      retries.current += 1
      retryTimer.current = setTimeout(() => { if (current()) void loadSession(next, session) }, wait)
    }
    const deny = async () => {
      if (activeSession.current !== session || client.getToken() !== next) return
      if (session.signingOut) session.denied = true
      else await finishDeniedSession()
    }
    try {
      check.current = checkProfile(api, scheduleRetry, () => { void deny().catch(() => {}) })
      const who = await check.current.result
      if (!current()) return
      check.current = null
      if (retryTimer.current !== null) clearTimeout(retryTimer.current)
      retryTimer.current = null
      retries.current = 0
      setMe(who)
      const orgs = who.orgs || []
      setOrgId(orgs.some((o) => o.id === stored) ? stored : (who.orgId || orgs[0]?.id || null))
      // Signed in (just now, or still from last time): this phone gets
      // pushes for them. Not awaited — the channels need not wait on a prompt.
      void registerForPush(api)
    } catch (err) {
      if (sessionEnded(err)) return deny()
      if (!current()) return
      check.current = null
      scheduleRetry()
    }
  }, [api, client, finishDeniedSession, stopRetrying])

  // Back in the foreground with the session not yet confirmed: look now
  // rather than wait out the timer.
  useEffect(() => {
    let background = AppState.currentState === 'background'
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') background = true
      if (state !== 'active') return
      const saved = client.getToken()
      if (saved && retryTimer.current) {
        retries.current = 0
        void load(saved, activeSession.current ?? undefined)
      } else if (saved && background) check.current?.resume()
      background = false
    })
    return () => { sub.remove(); stopRetrying() }
  }, [client, load, stopRetrying])

  // Ready as soon as the saved session is read: the screens show at once,
  // signed in, while the server confirms it (or cannot yet be reached).
  useEffect(() => {
    const scope = generation.current
    void SecureStore.getItemAsync(TOKEN_KEY)
      .then((saved) => {
        if (scope !== generation.current) return
        if (saved === CLEANUP_PENDING) return finishDeniedSession()
        const loading = load(saved)
        setReady(true)
        return loading
      })
      .catch(() => { if (generation.current === scope) setReady(true) })
  }, [finishDeniedSession, load])

  useEffect(() => (token ? watchPushToken(api) : undefined), [api, token])

  // Manual logout keeps the current account on screen until its drafts
  // are gone. A queued sign-in must observe the same cleanup failure.
  const finishManualLogout = () => {
    if (manualCleanup.current && manualCleanup.current !== 'retry') return manualCleanup.current
    const session = activeSession.current
    if (session) session.signingOut = true
    stopRetrying(session)
    manualCleanup.current = clearDrafts().then(() => {
      activeSession.current = null
      manualCleanup.current = null
      client.setToken(null)
      setToken(null); setMe(null); setOrgId(null)
    }, error => {
      manualCleanup.current = 'retry'
      if (session) {
        session.signingOut = false
        if (session.denied) void finishDeniedSession().catch(() => {})
      }
      throw error
    })
    return manualCleanup.current
  }

  const value: SessionValue = {
    ready, api, token, me, orgId,
    signIn: async (next, landIn) => {
      if (manualCleanup.current) await finishManualLogout()
      const pending = !me && client.getToken()
      const scope = stopRetrying()
      // Even a sign-in already in flight when the form disappears must
      // wait for the previous credential deletion before writing its own.
      if (deniedCleanup.current) {
        await clearDeniedDrafts()
        if (scope !== generation.current) return
      }
      let previousOrg: string | null = null
      let changedOrg = false
      try {
        // Store the restart credential last so an invitation that fails to
        // save its workspace cannot silently switch accounts on next launch.
        if (landIn) {
          previousOrg = await SecureStore.getItemAsync(ORG_KEY)
          if (scope !== generation.current) return
          await SecureStore.setItemAsync(ORG_KEY, landIn)
          changedOrg = true
          if (scope !== generation.current) return
        }
        await SecureStore.setItemAsync(TOKEN_KEY, next)
      } catch (error) {
        if (changedOrg && scope === generation.current) {
          const restore = previousOrg === null
            ? SecureStore.deleteItemAsync(ORG_KEY)
            : SecureStore.setItemAsync(ORG_KEY, previousOrg)
          await restore.catch(() => {})
        }
        if (pending && scope === generation.current && client.getToken() === pending) void load(pending)
        throw error
      }
      if (scope === generation.current) await load(next)
    },
    signOut: async () => {
      const saved = client.getToken()
      const session = activeSession.current
      if (session) session.signingOut = true
      const scope = stopRetrying(session)
      if (deniedCleanup.current) return clearDeniedDrafts()
      try {
        // First, while the session can still say whose phone this was.
        await unregisterPush(api)
        await SecureStore.deleteItemAsync(TOKEN_KEY)
      } catch (error) {
        // A failed logout must not strand a cancelled confirmation.
        if (saved && generation.current === scope && client.getToken() === saved) {
          if (session) session.signingOut = false
          if (session?.denied) void finishDeniedSession().catch(() => {})
          else if (!me) void load(saved, session ?? undefined)
        }
        throw error
      }
      // A failed workspace removal must still attempt draft cleanup.
      try {
        await SecureStore.deleteItemAsync(ORG_KEY)
      } finally {
        await finishManualLogout()
      }
    },
    chooseOrg: async (next) => { await SecureStore.setItemAsync(ORG_KEY, next); setOrgId(next) },
  }
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext)
  if (!value) throw new Error('useSession outside SessionProvider')
  return value
}
