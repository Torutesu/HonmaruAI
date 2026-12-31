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
const ORG_KEY = 'honmaru.org'
/// How long to wait before looking again when the server could not be
/// reached: soon at first, then once a minute.
const RETRY_MS = [3000, 10000, 30000, 60000]
/// A request with no network can hang for a minute or more; past this it
/// counts as not reachable, and is tried again later.
const ME_TIMEOUT_MS = 15000

// Both requests belong to one confirmation. The first profile or explicit
// denial wins. A transport failure cannot discard a still-useful response.
function checkProfile(api: Api) {
  let wakeTimer: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout>
  let cancel!: () => void
  let resume!: () => void
  const result = new Promise<Me>((resolve, reject) => {
    let pending = 1
    const send = () => {
      api.me().then(resolve, error => {
        pending--
        if (sessionEnded(error) || pending === 0) reject(error)
      })
    }
    cancel = () => reject(new Error('Session changed'))
    resume = () => {
      // Most near-complete requests finish without a second network call.
      if (wakeTimer !== undefined) return
      pending++
      wakeTimer = setTimeout(send, 100)
    }
    deadline = setTimeout(() => reject(new Error('timed out')), ME_TIMEOUT_MS)
    send()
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
  const [token, setToken] = useState<string | null>(null)
  const [me, setMe] = useState<Me | null>(null)
  const [orgId, setOrgId] = useState<string | null>(null)

  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const retries = useRef(0)
  const generation = useRef(0)
  const check = useRef<ReturnType<typeof checkProfile> | null>(null)
  const stopRetrying = useCallback(() => {
    generation.current++
    check.current?.cancel()
    check.current = null
    if (retryTimer.current) clearTimeout(retryTimer.current)
    retryTimer.current = null
    return generation.current
  }, [])

  const load = useCallback(async function loadSession(next: string | null) {
    const scope = stopRetrying()
    client.setToken(next)
    setToken(next)
    if (!next) { setMe(null); return }
    const stored = await SecureStore.getItemAsync(ORG_KEY)
    if (scope !== generation.current) return
    try {
      check.current = checkProfile(api)
      const who = await check.current.result
      if (scope !== generation.current) return
      check.current = null
      retries.current = 0
      setMe(who)
      const orgs = who.orgs || []
      setOrgId(orgs.some((o) => o.id === stored) ? stored : (who.orgId || orgs[0]?.id || null))
      // Signed in (just now, or still from last time): this phone gets
      // pushes for them. Not awaited — the channels need not wait on a prompt.
      void registerForPush(api)
    } catch (err) {
      if (scope !== generation.current) return
      check.current = null
      if (sessionEnded(err)) {
        // The server no longer knows this session: signed out.
        client.setToken(null)
        setToken(null); setMe(null); setOrgId(null)
        await clearDrafts()
        await SecureStore.deleteItemAsync(TOKEN_KEY)
        return
      }
      // Not reachable (yet): still signed in, in the workspace of last time,
      // and another look shortly.
      setOrgId((current) => current || stored)
      const wait = RETRY_MS[Math.min(retries.current, RETRY_MS.length - 1)]
      retries.current += 1
      retryTimer.current = setTimeout(() => { if (client.getToken() === next) void loadSession(next) }, wait)
    }
  }, [api, client, stopRetrying])

  // Back in the foreground with the session not yet confirmed: look now
  // rather than wait out the timer.
  useEffect(() => {
    let background = AppState.currentState === 'background'
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') background = true
      if (state !== 'active' || !background) return
      background = false
      const saved = client.getToken()
      if (saved && retryTimer.current) {
        retries.current = 0
        void load(saved)
      } else if (saved) check.current?.resume()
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
        const loading = load(saved)
        setReady(true)
        return loading
      })
      .finally(() => setReady(true))
  }, [load])

  useEffect(() => (token ? watchPushToken(api) : undefined), [api, token])

  const value: SessionValue = {
    ready, api, token, me, orgId,
    signIn: async (next, landIn) => {
      const pending = check.current || retryTimer.current
      const scope = stopRetrying()
      try {
        await SecureStore.setItemAsync(TOKEN_KEY, next)
        if (landIn) await SecureStore.setItemAsync(ORG_KEY, landIn)
      } catch (error) {
        if (pending && scope === generation.current) void load(client.getToken())
        throw error
      }
      if (scope === generation.current) await load(next)
    },
    signOut: async () => {
      stopRetrying()
      // First, while the session can still say whose phone this was.
      await unregisterPush(api)
      await SecureStore.deleteItemAsync(TOKEN_KEY)
      await SecureStore.deleteItemAsync(ORG_KEY)
      await clearDrafts()
      client.setToken(null)
      setToken(null); setMe(null); setOrgId(null)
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
