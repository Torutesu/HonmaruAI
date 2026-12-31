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
import { registerForPush, retryPushRegistration, unregisterPush, watchPushToken } from './push'
import { clearDrafts } from './drafts'

const TOKEN_KEY = 'honmaru.session'
const ORG_KEY = 'honmaru.org'
const PUSH_PENDING_KEY = 'honmaru.pushPending'
/// How long to wait before looking again when the server could not be
/// reached: soon at first, then once a minute.
const RETRY_MS = [3000, 10000, 30000, 60000]
/// A request with no network can hang for a minute or more; past this it
/// counts as not reachable, and is tried again later.
const ME_TIMEOUT_MS = 15000

function confirmWithTimeout(api: Api, controller: AbortController): Promise<Me> {
  const { signal } = controller
  let cancel: () => void
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error('Session confirmation stopped'))
    signal.addEventListener('abort', cancel)
  })
  // Settle our attempt even if the native fetch or response body ignores abort.
  const timer = setTimeout(() => controller.abort(), ME_TIMEOUT_MS)
  return Promise.race([api.me(signal), stopped]).finally(() => {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  })
}

export const API_BASE: string = (Constants.expoConfig?.extra as { apiBase?: string } | undefined)?.apiBase
  || 'https://tiktokforwork.torubj0904.workers.dev'

interface SessionValue {
  pushPending: boolean
  logoutFailed: boolean
  ready: boolean
  api: Api
  token: string | null
  isCurrentToken: (token: string | null) => boolean
  me: Me | null
  orgId: string | null
  /// `orgId`: where to land — the workspace an invitation just let them into.
  signIn: (token: string, orgId?: string | null) => Promise<void>
  signOut: () => Promise<void>
  chooseOrg: (orgId: string) => Promise<void>
  retryConfirmation: () => void
}

const SessionContext = createContext<SessionValue | null>(null)

// Keep the request-time credential behind a stable client, outside render.
function createSessionClient(clearIdentity: () => void) {
  let currentToken: string | null = null
  return {
    api: new Api({ base: API_BASE, token: () => currentToken }),
    getToken: () => currentToken,
    isCurrentToken: (token: string | null) => token !== null && token === currentToken,
    setToken: (next: string | null) => {
      // The previous profile cannot authorize screens under a replacement token.
      if (currentToken !== next) clearIdentity()
      currentToken = next
    },
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false)
  const [token, setToken] = useState<string | null>(null)
  const [me, setMe] = useState<Me | null>(null)
  const [orgId, setOrgId] = useState<string | null>(null)
  const [client] = useState(() => createSessionClient(() => { setMe(null); setOrgId(null) }))
  const api = client.api

  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const foregroundTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pushVersion = useRef(0)
  const [pushPending, setPushPending] = useState(false)
  const [logoutFailed, setLogoutFailed] = useState(false)
  const retries = useRef(0)
  const usedForegroundRetry = useRef(false)
  const attempt = useRef<AbortController | null>(null)
  const confirmed = useRef(false)
  const sessionVersion = useRef(0)
  const storage = useRef(Promise.resolve())
  const persist = useCallback((write: () => Promise<void>) => {
    const result = storage.current.then(write)
    storage.current = result.catch(() => {})
    return result
  }, [])

  const stopConfirming = useCallback(() => {
    if (foregroundTimer.current !== null) clearTimeout(foregroundTimer.current)
    foregroundTimer.current = null
    if (retryTimer.current !== null) clearTimeout(retryTimer.current)
    retryTimer.current = null
    const current = attempt.current
    attempt.current = null
    current?.abort()
  }, [])

  const replaceSession = useCallback((next: string | null) => {
    stopConfirming()
    setLogoutFailed(false)
    retries.current = 0
    usedForegroundRetry.current = false
    confirmed.current = false
    // Even a reissued identical token must confirm membership again.
    if (client.getToken() === next) { setMe(null); setOrgId(null) }
    client.setToken(next)
    setToken(next)
  }, [client, stopConfirming])

  const confirm = useCallback(async function confirmSession(next: string) {
    stopConfirming()
    const current = new AbortController()
    attempt.current = current
    try {
      const stored = await SecureStore.getItemAsync(ORG_KEY)
      if (attempt.current !== current) return
      const who = await confirmWithTimeout(api, current)
      if (attempt.current !== current) return
      const orgs = who.orgs || []
      confirmed.current = true
      setOrgId(orgs.some((o) => o.id === stored) ? stored : (who.orgId || orgs[0]?.id || null))
      setMe(who)
      // The channels need not wait on a push permission prompt.
      const version = sessionVersion.current
      void registerForPush(api, () => confirmed.current && client.isCurrentToken(next), ok => {
        if (version !== sessionVersion.current) return
        // Publish in event order. A slow native delete must never dismiss a
        // later failure. The storage queue preserves that order on disk too.
        pushVersion.current += 1
        setPushPending(!ok)
        void persist(async () => {
          if (version !== sessionVersion.current) return
          if (ok) await SecureStore.deleteItemAsync(PUSH_PENDING_KEY)
          else await SecureStore.setItemAsync(PUSH_PENDING_KEY, '1')
        })
      })
    } catch (err) {
      if (attempt.current !== current) return
      if (sessionEnded(err)) {
        sessionVersion.current += 1
        replaceSession(null)
        await persist(async () => {
          // A locked credential must never skip draft cleanup or reject a
          // background confirmation. Keep later sign-ins behind both writes.
          await Promise.allSettled([
            clearDrafts(),
            SecureStore.deleteItemAsync(TOKEN_KEY)
              .catch(() => SecureStore.setItemAsync(TOKEN_KEY, '')),
            SecureStore.deleteItemAsync(ORG_KEY),
          ])
        })
        return
      }
      const delay = RETRY_MS[Math.min(retries.current, RETRY_MS.length - 1)]
      retries.current += 1
      retryTimer.current = setTimeout(() => {
        usedForegroundRetry.current = false
        void confirmSession(next)
      }, delay)
    } finally {
      if (attempt.current === current) attempt.current = null
    }
  }, [api, client, persist, replaceSession, stopConfirming])

  useEffect(() => {
    let wasBackgrounded = AppState.currentState === 'background'
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') wasBackgrounded = true
      if (state !== 'active' || !wasBackgrounded) return
      wasBackgrounded = false
      const saved = client.getToken()
      if (saved && confirmed.current) retryPushRegistration(api)
      if (!saved || usedForegroundRetry.current || (!attempt.current && retryTimer.current === null)) return
      // Give a response already on its way back one short chance to finish.
      usedForegroundRetry.current = true
      if (!attempt.current) return void confirm(saved)
      foregroundTimer.current = setTimeout(() => {
        foregroundTimer.current = null
        if (!confirmed.current && client.getToken() === saved) void confirm(saved)
      }, 100)
    })
    return () => {
      sub.remove()
      confirmed.current = false
      sessionVersion.current += 1
      stopConfirming()
    }
  }, [api, client, confirm, stopConfirming])

  // The saved token can show the signed-in shell while /me confirms identity
  // and workspace membership for the routes that require them.
  useEffect(() => {
    let live = true
    const version = sessionVersion.current
    const initialPush = pushVersion.current
    void SecureStore.getItemAsync(PUSH_PENDING_KEY).then(flag => {
      if (live && version === sessionVersion.current && initialPush === pushVersion.current && flag) setPushPending(true)
    }).catch(() => {})
    void SecureStore.getItemAsync(TOKEN_KEY)
      .catch(() => null)
      .then((saved) => {
        if (!live) return
        if (saved && version === sessionVersion.current) {
          replaceSession(saved)
          void confirm(saved)
        }
        setReady(true)
      })
    return () => { live = false }
  }, [confirm, replaceSession])

  useEffect(() => (token ? watchPushToken(api) : undefined), [api, token])

  const resumeConfirmation = (version: number) => {
    const saved = client.getToken()
    if (saved && sessionVersion.current === version && !confirmed.current) void confirm(saved)
  }

  const value: SessionValue = {
    ready, api, token, me, orgId, isCurrentToken: client.isCurrentToken,
    signIn: async (next, landIn) => {
      const version = ++sessionVersion.current
      stopConfirming()
      try {
        await persist(async () => {
          if (sessionVersion.current !== version) return
          const previousToken = client.getToken()
          const previousOrg = landIn ? await SecureStore.getItemAsync(ORG_KEY) : null
          if (sessionVersion.current !== version) return
          if (landIn) await SecureStore.setItemAsync(ORG_KEY, landIn)
          let committed = false
          try {
            if (sessionVersion.current !== version) return
            await SecureStore.setItemAsync(TOKEN_KEY, next)
            if (sessionVersion.current !== version) {
              // A newer sign-in or logout arrived during the native write.
              // Undo it before the queued operation can read or fail.
              try {
                if (previousToken) await SecureStore.setItemAsync(TOKEN_KEY, previousToken)
                else await SecureStore.deleteItemAsync(TOKEN_KEY)
              } catch {
                // If the old credential cannot be restored, sign out rather
                // than leaving the superseded account ready for restart.
                replaceSession(null)
                await SecureStore.deleteItemAsync(TOKEN_KEY)
                  .catch(() => SecureStore.setItemAsync(TOKEN_KEY, ''))
              }
              return
            }
            // Publish inside the storage queue, with no await after the check.
            replaceSession(next)
            committed = true
          } finally {
            if (!committed && landIn) {
              const restore = previousOrg === null
                ? SecureStore.deleteItemAsync(ORG_KEY)
                : SecureStore.setItemAsync(ORG_KEY, previousOrg)
              await restore.catch(() => {})
            }
          }
        })
      } catch (err) {
        // A failed save leaves the old credential in use. Resume its paused
        // confirmation if this is still the latest session operation.
        resumeConfirmation(version)
        throw err
      }
      if (sessionVersion.current !== version) return
      await confirm(next)
    },
    signOut: async () => {
      const version = ++sessionVersion.current
      stopConfirming()
      await persist(async () => {
        // Device cleanup can fail offline. Never keep an account open just
        // to retry it, or replay its DELETE with a later user's credentials.
        try {
          if (!await unregisterPush(api)) throw Error('Notification cleanup incomplete.')
          setPushPending(false)
          await SecureStore.deleteItemAsync(PUSH_PENDING_KEY).catch(() => {})
        } catch {
          setPushPending(true)
          await SecureStore.setItemAsync(PUSH_PENDING_KEY, '1').catch(() => {})
        }
        try {
          await SecureStore.deleteItemAsync(TOKEN_KEY)
          if (await SecureStore.getItemAsync(TOKEN_KEY)) throw Error('Could not sign out on this phone.')
        } catch (err) {
          setLogoutFailed(true)
          resumeConfirmation(version)
          throw err
        }
        try {
          await SecureStore.deleteItemAsync(ORG_KEY)
        } finally {
          // Clear drafts before releasing the session even when workspace cleanup fails.
          await clearDrafts()
          replaceSession(null)
        }
      })
    },
    pushPending, logoutFailed,
    retryConfirmation: () => {
      if (token && client.getToken() === token && (attempt.current || retryTimer.current !== null)) {
        resumeConfirmation(sessionVersion.current)
      }
    },
    chooseOrg: async (next) => {
      if (!token || client.getToken() !== token) return
      const version = sessionVersion.current
      const isCurrent = () => sessionVersion.current === version && client.getToken() === token
      await persist(async () => {
        if (isCurrent()) await SecureStore.setItemAsync(ORG_KEY, next)
      })
      if (isCurrent()) setOrgId(next)
    },
  }
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext)
  if (!value) throw new Error('useSession outside SessionProvider')
  return value
}
