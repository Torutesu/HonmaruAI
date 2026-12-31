// Push notifications: asking, registering this phone with the Worker, and
// opening the conversation a tapped notification is about.
//
// The token is the phone's native one — APNs on an iPhone, FCM on Android —
// from getDevicePushTokenAsync, not an Expo push token: the Worker sends to
// Apple and Google itself (worker/src/apns.js, worker/src/fcm.js), as it
// always has for the iPhone app.
//
// Remote notifications need a development build; Expo Go on Android has none
// since SDK 53, and a simulator has no token. Every step here gives up quietly
// rather than stand between a person and their messages.

import * as Device from 'expo-device'
import * as Notifications from 'expo-notifications'
import * as SecureStore from 'expo-secure-store'
import { Platform } from 'react-native'
import { pushTarget, type AnyPushTarget, type Api } from '@honmaru/core'
import * as Application from 'expo-application'

const UNREAD = 'unread'
const CLEANUP_KEY = 'honmaru.pushCleanup'
const PUSH_TOKEN_KEY = 'honmaru.pushToken'

/// The Android channel messages arrive on; the Worker names it in every FCM
/// message (`channelId`), and app.json makes it the default.
export const MESSAGES_CHANNEL = 'messages'

// Hide foreground deliveries until this session owns the registration.
let registered = false
let nativeReset = Promise.resolve()
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: registered,
    shouldShowList: registered,
    shouldPlaySound: registered,
    shouldSetBadge: false,
  }),
})

// Serialize rotations within one session. An abandoned request must not
// hold up the next account, even when the transport never settles.
let writes = Promise.resolve()
interface Registration {
  api: Api
  valid: () => boolean
  onStatus?: (ok: boolean) => void
  allowed: boolean
  revision: number
  latest?: string
  retry: boolean
}
let active: Registration | null = null
// Include attempts with an uncertain response. A failed POST can still have
// reached the Worker. Keep the last known tokens even if local storage breaks.
let known = new Set<string>()
// A DELETE is scoped to the signed-in account. Only a successful takeover
// of the same token proves a previous account no longer owns it.
const unresolved = new Set<string>()
const posting = new Set<{ token: string }>()

async function saveCleanup() {
  if (unresolved.size) await SecureStore.setItemAsync(CLEANUP_KEY, JSON.stringify([...unresolved]))
  else await SecureStore.deleteItemAsync(CLEANUP_KEY)
}

async function recordedTokens() {
  const pending = await SecureStore.getItemAsync(CLEANUP_KEY)
  if (pending && pending !== UNREAD) {
    const tokens: unknown = JSON.parse(pending)
    if (!Array.isArray(tokens)) throw Error('Invalid push cleanup')
    for (const token of tokens) {
      if (typeof token !== 'string') throw Error('Invalid push cleanup')
      unresolved.add(token)
    }
  }
  const raw = await SecureStore.getItemAsync(PUSH_TOKEN_KEY)
  if (!raw) return new Set(known)
  const entries: unknown = raw.startsWith('[') ? JSON.parse(raw) : [raw]
  if (!Array.isArray(entries) || !entries.every(t => typeof t === 'string' && t)) {
    throw Error('Invalid push registration')
  }
  if (pending === UNREAD) for (const token of entries) unresolved.add(token)
  return new Set<string>([...known, ...entries])
}

async function remember(tokens: Set<string>) {
  const values = [...tokens]
  await SecureStore.setItemAsync(PUSH_TOKEN_KEY, values.length === 1 ? values[0] : JSON.stringify(values))
  known = tokens
}

function abandonWrites() {
  writes = Promise.resolve()
  for (const token of known) unresolved.add(token)
}

function enqueue(write: () => Promise<void>) {
  const result = writes.then(write)
  writes = result.catch(() => {})
  return result
}

/// Ask (once; after that the system remembers), fetch this phone's token and
/// hand it to the Worker for whoever is signed in. Called on every sign-in and
/// every launch, because Apple and Google reissue tokens. Returns the token,
/// or null when there is none to be had.
export async function registerForPush(api: Api, valid = () => true, onStatus?: (ok: boolean) => void): Promise<string | null> {
  const current: Registration = { api, valid, onStatus, allowed: false, revision: 0, retry: false }
  if (active) abandonWrites()
  active = current
  registered = false
  if (!Device.isDevice || (Platform.OS !== 'ios' && Platform.OS !== 'android')) return null
  try {
    const reset = nativeReset
    if (!await bounded(reset.then(() => true), 5000)) {
      // A late OS reset can invalidate the token acquired in the meantime.
      void reset.then(async () => {
        if (active !== current || !valid() || !current.allowed) return
        const revision = current.revision
        const { data } = await Notifications.getDevicePushTokenAsync()
        if (active === current && valid() && revision === current.revision && typeof data === 'string' && data) {
          await sendToken(current, data)
        }
      }).catch(() => {})
    }
    if (active !== current || !valid()) return null
    if (Platform.OS === 'android') {
      // Before asking: Android 13 shows the permission prompt only once a
      // channel exists.
      await Notifications.setNotificationChannelAsync(MESSAGES_CHANNEL, {
        name: 'Messages',
        importance: Notifications.AndroidImportance.HIGH,
      })
    }
    let { status } = await Notifications.getPermissionsAsync()
    if (active !== current || !valid()) return null
    if (status !== 'granted') status = (await Notifications.requestPermissionsAsync()).status
    if (status !== 'granted' || active !== current || !valid()) return null
    current.allowed = true
    const revision = current.revision
    const data = current.latest ?? (await Notifications.getDevicePushTokenAsync()).data
    if (active !== current || current.revision !== revision || !valid() || typeof data !== 'string' || !data) return null
    await sendToken(current, data)
    return registered && active === current ? current.latest ?? null : null
  } catch (err) {
    // No Firebase config in this build (google-services.json), no APNs
    // entitlement, or the Worker unreachable: the app works without push.
    console.warn('push registration failed', err instanceof Error ? err.message : err)
    return null
  }
}

async function sendToken(current: Registration, deviceToken: string) {
  // Order by native event time, before iOS metadata or network work can race.
  const revision = ++current.revision
  const latest = () => active === current && current.valid() && current.revision === revision
  current.latest = deviceToken
  current.retry = false
  registered = false
  try {
    const target = Platform.OS === 'ios' ? await iosTarget() : {}
    await enqueue(async () => {
      if (!latest()) return
      const tokens = await recordedTokens()
      if (!latest()) return
      tokens.add(deviceToken)
      await remember(tokens)
      if (!latest()) return
      const request = { token: deviceToken }
      posting.add(request)
      try {
        await current.api.registerDevice({
          deviceToken,
          platform: Platform.OS === 'android' ? 'android' : 'ios',
          ...target,
        })
      } finally {
        posting.delete(request)
        // An old POST may have landed after the new account took ownership.
        const next = active
        if (next && next !== current && next.allowed && next.valid() && next.latest === deviceToken) {
          void sendToken(next, deviceToken).catch(() => {})
        }
      }
      if (!latest()) return
      registered = true
      if (unresolved.size) {
        if (![...posting].some(entry => entry.token === deviceToken)) unresolved.delete(deviceToken)
        await saveCleanup()
      }
      if (!latest()) return
      if (tokens.size > 1) {
        await removeTokens(current.api, [...tokens].filter(token => token !== deviceToken && !unresolved.has(token)))
        if (!latest()) return
        await remember(new Set([deviceToken]))
      }
      if (latest()) current.onStatus?.(unresolved.size === 0)
    })
  } catch (error) {
    if (latest()) {
      current.retry = true
      current.onStatus?.(false)
    }
    throw error
  }
}

async function removeTokens(api: Api, tokens: string[]) {
  const results = await Promise.allSettled(tokens.map(token => api.unregisterDevice(token)))
  if (results.some(result => result.status === 'rejected')) throw Error('Could not remove push registration.')
}

export function retryPushRegistration(api: Api) {
  const current = active
  if (current?.api === api && current.retry && current.latest && current.valid()) {
    void sendToken(current, current.latest).catch(() => {})
  }
}

/// Which app this is and which APNs gateway issued its token, as the phone
/// knows them: the bundle id (the Worker sends under it as the APNs topic),
/// and the entitlement the build was signed with — a development build's
/// token is a sandbox token even when its JavaScript runs in release mode.
async function iosTarget(): Promise<{ appId?: string; environment: 'sandbox' | 'production' }> {
  const signed = await Application.getIosPushNotificationServiceEnvironmentAsync().catch(() => null)
  const environment = signed === 'development' ? 'sandbox' : signed === 'production' ? 'production' : (__DEV__ ? 'sandbox' : 'production')
  return { ...(Application.applicationId ? { appId: Application.applicationId } : {}), environment }
}

/// A token reissued while the app is open goes to the Worker at once.
export function watchPushToken(api: Api): () => void {
  let live = true
  const sub = Notifications.addPushTokenListener(({ data }) => {
    const current = active
    if (!live || !current || current.api !== api || !current.valid() || typeof data !== 'string' || !data) return
    if (!current.allowed) current.latest = data
    else void sendToken(current, data).catch(() => {})
  })
  return () => { live = false; sub.remove() }
}

async function bounded<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), ms)
  })
  try { return await Promise.race([work, deadline]) }
  finally { clearTimeout(timer) }
}

/// Forget this phone on the Worker, before the session that owns it ends, so
/// the next person to sign in here is not sent the last one's messages.
/// Returns false if we could only remove the native token and could not
/// check the saved rotation history.
export async function unregisterPush(api: Api): Promise<boolean> {
  const latest = active?.latest
  active = null
  registered = false
  // Clear the departing account's notification center and launch target.
  void Notifications.dismissAllNotificationsAsync?.().catch(() => {})
  Notifications.clearLastNotificationResponse?.()
  try {
    return await removeRegistration(api, latest) && !unresolved.size
  } catch (error) {
    abandonWrites()
    if (unresolved.size) await bounded(saveCleanup().catch(() => {}), 1000)
    // Do not retain a session credential for a future DELETE. Ask the OS to
    // stop delivery and order a later registration behind this native call.
    nativeReset = nativeReset.then(async () => {
      await Notifications.unregisterForNotificationsAsync()
    }).catch(() => {})
    throw error
  }
}

async function removeRegistration(api: Api, latest?: string) {
  if (!await bounded(writes.then(() => true), 5000)) {
    throw new Error('Push registration is still pending. Please retry sign-out.')
  }
  // Reading the device identifier gets its own deadline. A locked store is
  // not evidence that there is no device to remove.
  let unread = false
  const lookup = recordedTokens().catch(async () => {
    unread = true
    const { data } = await Notifications.getDevicePushTokenAsync()
    return typeof data === 'string' && data ? new Set([...known, data]) : undefined
  })
  const tokens = await bounded(lookup, 10000)
  if (!tokens) throw new Error('Could not read push registration. Please try again.')
  if (!tokens.size) return true

  known = tokens
  let expired = false
  const removal = enqueue(async () => {
    await removeTokens(api, [...tokens].filter(token => token === latest || !unresolved.has(token)))
    if (expired) return
    if (unread) {
      // Leave the unavailable history intact for the next successful read.
      if (!unresolved.size) await SecureStore.setItemAsync(CLEANUP_KEY, UNREAD)
      return
    }
    known.clear()
    await SecureStore.deleteItemAsync(PUSH_TOKEN_KEY).catch(() => {})
  })
  if (!await bounded(removal.then(() => true), 5000)) {
    expired = true
    throw new Error('Push removal is still pending. Please retry sign-out.')
  }
  return !unread
}

/// Where a tapped notification points: the parsed data on either platform,
/// and on Android the raw FCM data as well.
export function targetOf(response: Notifications.NotificationResponse | null | undefined): AnyPushTarget | null {
  const request = response?.notification?.request
  if (!request) return null
  const trigger = request.trigger as { remoteMessage?: { data?: Record<string, string> } } | null
  return pushTarget(request.content.data, trigger?.remoteMessage?.data)
}

/// The tap that opened the app, and every tap while it is open, each handled
/// once. `open` is called only once the session is ready for it.
export function onNotificationTap(open: (target: AnyPushTarget) => void): () => void {
  const handle = (response: Notifications.NotificationResponse | null) => {
    const target = targetOf(response)
    if (!target) return
    // Handled: a later mount must not open it again.
    Notifications.clearLastNotificationResponse()
    open(target)
  }
  handle(Notifications.getLastNotificationResponse())
  const sub = Notifications.addNotificationResponseReceivedListener(handle)
  return () => sub.remove()
}
