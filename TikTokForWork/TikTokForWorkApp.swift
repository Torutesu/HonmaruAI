import SwiftUI
import UIKit

/// The only thing UIKit is still needed for: APNs hands the device token to the
/// app delegate and nowhere else.
final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        PushService.shared.installActions()
        return true
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        Task { @MainActor in
            PushService.shared.register(deviceToken: deviceToken, sessionToken: SessionStore.sessionToken)
        }
    }

    /// A silent push: what was read on another device comes down here too,
    /// even while the app is not open.
    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        guard userInfo["kind"] as? String == "read" else {
            completionHandler(.noData)
            return
        }
        // Looked at in Activity: those messages' own notifications.
        if let ids = userInfo["messageIds"] as? [String] {
            PushService.clearDelivered(messageIds: ids)
            completionHandler(.newData)
            return
        }
        guard let channel = userInfo["channel"] as? String else {
            completionHandler(.noData)
            return
        }
        let parentId = (userInfo["parentId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let readUpTo = (userInfo["lastReadAt"] as? String).flatMap(PushService.parseDate)
        PushService.clearDelivered(channel: channel, parentId: parentId, orgId: userInfo["orgId"] as? String, readUpTo: readUpTo)
        completionHandler(.newData)
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        // Not fatal, and not worth an alert: the user simply is not told about
        // decisions until the next launch tries again. The feed still works,
        // and Notifications in You says what went wrong.
        print("APNs registration failed: \(error.localizedDescription)")
        Task { @MainActor in PushService.shared.registrationFailed(error) }
    }
}

@main
struct TikTokForWorkApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var appState = AppState()
    @StateObject private var push = PushService.shared
    @Environment(\.scenePhase) private var scenePhase
    /// The logo on launch, until the first screen is ready.
    @State private var splashing = true

    var body: some Scene {
        WindowGroup {
            ZStack {
                RootView(launchFinished: !splashing)
                    .environmentObject(appState)
                    .environmentObject(push)
                    .environmentObject(SubscriptionService.shared)
                    .environment(\.locale, appState.language.locale ?? Locale.autoupdatingCurrent)
                    .preferredColorScheme(appState.appearance.colorScheme)
                if splashing && !appState.isAwaitingAIConsent {
                    SplashView(ready: !appState.isBootstrapping) { splashing = false }
                        .zIndex(1)
                }
            }
            .alert("Reply not confirmed", isPresented: Binding(
                get: { push.pendingRetry != nil },
                set: { if !$0 { push.pendingRetry = nil } }
            ), presenting: push.pendingRetry) { id in
                Button("Try again") { Task { await push.resolveRetry(id, discard: false) } }
                Button("Discard", role: .destructive) { Task { await push.resolveRetry(id, discard: true) } }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            // A socket dropped while the app was backgrounded produces no
            // receive-loop error to react to, so nothing would ever notice it
            // died. Coming back to the foreground is the signal.
            guard phase == .active else { return }
            appState.resumeConnectivity()
            Task { await push.refreshAuthorization() }
            // The language may have been changed on the web meanwhile.
            Task { await appState.adoptAccountLanguage() }
            // A release may have gone out while the app was away.
            Task { await AppUpdateService.shared.check(backend: appState.backendBaseURL) }
        }
    }
}
