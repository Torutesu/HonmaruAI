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

// Device ownership is shared by all sessions on this installation. Serialize
// network mutations even when a caller stops waiting for the response.
let writes = Promise.resolve()
let generation = 0
let closing = false
function enqueue(write: () => Promise<void>) {
  const result = writes.then(write)
  writes = result.catch(() => {})
  return result
}

/// Ask (once; after that the system remembers), fetch this phone's token and
/// hand it to the Worker for whoever is signed in. Called on every sign-in and
/// every launch, because Apple and Google reissue tokens. Returns the token,
/// or null when there is none to be had.
export async function registerForPush(api: Api): Promise<string | null> {
  const current = ++generation
  closing = false
  registered = false
  if (!Device.isDevice || (Platform.OS !== 'ios' && Platform.OS !== 'android')) return null
  try {
    await Promise.all([nativeReset, writes])
    if (closing || generation !== current) return null
    if (Platform.OS === 'android') {
      // Before asking: Android 13 shows the permission prompt only once a
      // channel exists.
      await Notifications.setNotificationChannelAsync(MESSAGES_CHANNEL, {
        name: 'Messages',
        importance: Notifications.AndroidImportance.HIGH,
      })
    }
    let { status } = await Notifications.getPermissionsAsync()
    if (closing || generation !== current) return null
    if (status !== 'granted') status = (await Notifications.requestPermissionsAsync()).status
    if (status !== 'granted' || closing || generation !== current) return null
    const { data } = await Notifications.getDevicePushTokenAsync()
    if (typeof data !== 'string' || !data) return null
    await sendToken(api, data, current)
    return registered && generation === current ? data : null
  } catch (err) {
    // No Firebase config in this build (google-services.json), no APNs
    // entitlement, or the Worker unreachable: the app works without push.
    console.warn('push registration failed', err instanceof Error ? err.message : err)
    return null
  }
}

async function sendToken(api: Api, deviceToken: string, current: number) {
  const target = Platform.OS === 'ios' ? await iosTarget() : {}
  await enqueue(async () => {
    if (closing || generation !== current) return
    // Never create a registration that logout cannot find.
    await SecureStore.setItemAsync(PUSH_TOKEN_KEY, deviceToken)
    if (closing || generation !== current) return
    await api.registerDevice({
      deviceToken,
      platform: Platform.OS === 'android' ? 'android' : 'ios',
      ...target,
    })
    if (!closing && generation === current) registered = true
  })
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
  const sub = Notifications.addPushTokenListener(({ data }) => {
    if (registered && !closing && typeof data === 'string' && data) void sendToken(api, data, generation).catch(() => {})
  })
  return () => sub.remove()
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
export async function unregisterPush(api: Api): Promise<void> {
  closing = true
  registered = false
  generation++
  // Clear the departing account's notification center and launch target.
  void Notifications.dismissAllNotificationsAsync?.().catch(() => {})
  Notifications.clearLastNotificationResponse?.()
  try {
    await removeRegistration(api)
  } catch (error) {
    // Do not retain a session credential for a future DELETE. Ask the OS to
    // stop delivery and order a later registration behind this native call.
    nativeReset = nativeReset.then(async () => {
      await Notifications.unregisterForNotificationsAsync()
    }).catch(() => {})
    throw error
  }
}

async function removeRegistration(api: Api) {
  if (!await bounded(writes.then(() => true), 5000)) {
    throw new Error('Push registration is still pending. Please retry sign-out.')
  }
  // Reading the device identifier gets its own deadline. A locked store is
  // not evidence that there is no device to remove.
  const lookup = SecureStore.getItemAsync(PUSH_TOKEN_KEY).catch(async () => {
    // A damaged local entry need not strand the user. Ask the OS directly
    // without requesting notification permission or registering again.
    const { data } = await Notifications.getDevicePushTokenAsync()
    return typeof data === 'string' && data ? data : undefined
  })
  const token = await bounded(lookup, 10000)
  if (token === undefined) throw new Error('Could not read push registration. Please try again.')
  if (!token) return

  const removal = enqueue(async () => {
    await api.unregisterDevice(token)
    await SecureStore.deleteItemAsync(PUSH_TOKEN_KEY).catch(() => {})
  })
  if (!await bounded(removal.then(() => true), 5000)) {
    throw new Error('Push removal is still pending. Please retry sign-out.')
  }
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
