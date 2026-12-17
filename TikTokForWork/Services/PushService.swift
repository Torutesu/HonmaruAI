import Foundation
import UIKit
import UserNotifications

/// Push notifications, and the one decision that matters about them: when to ask.
///
/// Asking at launch is the reflex, and it is why so many apps get a permanent
/// "Don't Allow" — the user has been given no reason yet. iOS grants exactly one
/// prompt, ever, so spending it on a cold first screen throws it away. This asks
/// after the first decision has been made, at the moment the value of "we will
/// tell you when the next one arrives" is obvious.
@MainActor
final class PushService: NSObject, ObservableObject {
    static let shared = PushService()

    /// Enabled alongside the APNs entitlement in project.yml. Debug uses
    /// development APNs; Release uses the production distribution profile.
    static let isEnabledInThisBuild = true

    @Published private(set) var authorization: UNAuthorizationStatus = .notDetermined

    /// Whether this iPhone is known to the server as somewhere to send
    /// notifications. Allowed but never registered is the quiet failure:
    /// nothing arrives and nothing says why (#236).
    enum Registration: Equatable { case unregistered, registering, registered, failed(String) }
    @Published private(set) var registration: Registration = .unregistered

    /// How iOS shows what arrives, when it is allowed: banners off means a
    /// notification goes to Notification Center without a sound or a look;
    /// in the Scheduled Summary it arrives later, in a batch.
    @Published private(set) var bannersOff = false
    @Published private(set) var inScheduledSummary = false

    /// A card's notification tapped: the card and its workspace, for Home
    /// to open once both are there.
    @Published var pendingCard: CardTarget?
    /// A chat notification tapped: where its message is, to open it there.
    @Published var pendingMessage: MessageTarget?
    /// An App conversation notification tapped. The native Harness opens the
    /// exact App and record; the message id remains available as context.
    @Published var pendingApp: AppTarget?

    /// The card a notification is about, and the workspace it is in, as the
    /// Worker sends it (worker/src/notify.js).
    struct CardTarget: Equatable {
        let orgId: String?
        let cardId: String
        /// Each tap is its own: the same card tapped again is opened again.
        let tap = UUID()

        init?(_ info: [AnyHashable: Any]) {
            guard info["kind"] as? String != "message",
                  let cardId = info["cardId"] as? String, !cardId.isEmpty else { return nil }
            self.cardId = cardId
            self.orgId = (info["orgId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        }
    }

    /// Where a chat notification's message lives, as the Worker sends it.
    struct MessageTarget: Equatable {
        let orgId: String?
        let channel: String
        let messageId: String
        let parentId: String?

        init?(_ info: [AnyHashable: Any]) {
            guard info["kind"] as? String == "message",
                  let channel = info["channel"] as? String, !channel.isEmpty,
                  let messageId = info["messageId"] as? String, !messageId.isEmpty else { return nil }
            self.channel = channel
            self.messageId = messageId
            self.orgId = (info["orgId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            self.parentId = (info["parentId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        }
    }

    /// An App notification carries the exact App and optional record scope.
    /// The native app has record detail but no App conversation UI. Preserve
    /// the originating message id while routing to the exact record.
    struct AppTarget: Hashable, Identifiable {
        let orgId: String
        let appId: String
        let messageId: String
        let tableId: String?
        let rowId: String?
        let tap = UUID()
        var id: UUID { tap }

        init?(_ info: [AnyHashable: Any]) {
            let messageId = (info["messageId"] as? String) ?? (info["messageId"] as? NSNumber)?.stringValue
            guard info["kind"] as? String == "app_activity",
                  let orgId = info["orgId"] as? String, !orgId.isEmpty,
                  let appId = info["appId"] as? String, !appId.isEmpty,
                  let messageId, !messageId.isEmpty else { return nil }
            self.orgId = orgId
            self.appId = appId
            self.messageId = messageId
            let table = (info["tableId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            let row = (info["rowId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            if let table, let row { self.tableId = table; self.rowId = row }
            else { self.tableId = nil; self.rowId = nil }
        }
    }

    private var backendBaseURL: URL?
    /// This iPhone's APNs token. It belongs to the phone, not to whoever is
    /// signed in, so signing out keeps it: forgetting it meant signing in
    /// again registered nothing until the next time the app came forward.
    private var deviceToken: String?
    private var didRequestThisLaunch = false
    /// Registrations and removals, one after another. A sign-out's DELETE
    /// that reached the server after the next sign-in's POST removed the
    /// phone it had just registered — the same token, the same account.
    private var serverWork: Task<Void, Never>?

    private enum Action {
        static let chat = "HONMARU_CHAT"
        static let reply = "HONMARU_REPLY"
        static let failed = "HONMARU_REPLY_FAILED"
        static let retry = "HONMARU_REPLY_RETRY"
    }

    private var sending = Set<String>()
    @Published var pendingRetry: String?

    func resolveRetry(_ id: String, discard: Bool) async {
        await handleReply(action: discard ? UNNotificationDismissActionIdentifier : Action.retry, retryId: id)
    }

    /// Install before launch returns. A background action can be the only
    /// reason the process starts, before AppState bootstraps its services.
    func installActions() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let reply = UNTextInputNotificationAction(
            identifier: Action.reply, title: String(localized: "Reply"), options: [.authenticationRequired],
            textInputButtonTitle: String(localized: "Send"), textInputPlaceholder: String(localized: "Message")
        )
        let retry = UNNotificationAction(identifier: Action.retry, title: String(localized: "Try again"),
                                         options: [.authenticationRequired])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: Action.chat, actions: [reply], intentIdentifiers: []),
            UNNotificationCategory(identifier: Action.failed, actions: [retry], intentIdentifiers: [], options: [.customDismissAction]),
        ])
    }

    private enum ReplyFailure {
        /// Kept, and worth trying again with the same clientId.
        case retry(String)
        /// Refused for good. The draft is gone; the conversation is a tap away.
        case open(NotificationReply)
        /// Nothing this sign-in can send.
        case account
    }

    private func replyFailure(_ failure: ReplyFailure) async {
        let content = UNMutableNotificationContent()
        content.sound = .default
        var identifier = UUID().uuidString
        var retryId: String?
        switch failure {
        case .retry(let id):
            content.body = String(localized: "Reply not confirmed. Expand to try again.")
            content.categoryIdentifier = Action.failed
            content.userInfo = ["retryId": id]
            identifier = id
            retryId = id
        case .open(let draft):
            // No category: a tap goes the way a chat notification's does,
            // to the conversation, where the reply can be written again.
            content.body = String(localized: "Reply not sent. Tap to open the conversation in Honmaru.")
            content.userInfo = draft.conversation
            identifier = draft.clientId
        case .account:
            content.body = String(localized: "Reply not sent. Check your account and workspace in Honmaru.")
        }
        let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
        do { try await UNUserNotificationCenter.current().add(request) }
        catch { pendingRetry = retryId }
    }

    private func handleReply(_ response: UNNotificationResponse) async {
        let content = response.notification.request.content
        let info = content.userInfo
        if content.categoryIdentifier == Action.failed, let id = info["retryId"] as? String {
            if response.actionIdentifier == UNNotificationDefaultActionIdentifier {
                pendingRetry = id
            } else {
                await handleReply(action: response.actionIdentifier, retryId: id)
            }
        } else if content.categoryIdentifier == Action.chat, response.actionIdentifier == Action.reply,
                  let input = response as? UNTextInputNotificationResponse {
            await handleReply(action: Action.reply, input: NotificationReply(info, text: input.userText))
        }
    }

    private func handleReply(action: String, retryId: String? = nil, input: NotificationReply? = nil) async {
        let dismissed = action == UNNotificationDismissActionIdentifier
        guard let token = SessionStore.sessionToken, !token.isEmpty else {
            if !dismissed { await replyFailure(input.map(ReplyFailure.open) ?? .account) }
            return
        }

        // The existing chat draft cleanup removes these on sign-out. Keep
        // text out of notification previews and bind retries to one sign-in.
        let defaults = UserDefaults.standard
        let prefix = "chat.draft.notification." + SessionStore.consentMark(forSessionToken: token) + "."
        let draft: NotificationReply
        if let retryId {
            let key = prefix + retryId
            if dismissed {
                defaults.removeObject(forKey: key)
                return
            }
            guard action == Action.retry, let data = defaults.data(forKey: key),
                  let saved = try? JSONDecoder().decode(NotificationReply.self, from: data) else {
                await replyFailure(.account)
                return
            }
            draft = saved
        } else {
            guard let input else {
                if !dismissed { await replyFailure(.account) }
                return
            }
            draft = input
        }
        let id = draft.clientId
        guard sending.insert(id).inserted else { return }
        defer { sending.remove(id) }
        let key = prefix + id
        // Kept before anything that can fail, so every failure below can be
        // tried again, or is dropped on purpose with the conversation offered.
        defaults.set(try? JSONEncoder().encode(draft), forKey: key)

        guard let account = SessionStore.accountID,
              let base = BackendURL.httpBase(from: AppConfig.relayURL),
              SessionStore.aiConsentSession == SessionStore.consentMark(forSessionToken: token) else {
            await replyFailure(.retry(id))
            return
        }
        // Sent to the push's own workspace, which need not be the one open
        // here; the open workspace is never switched for it.
        guard draft.matches(account: account) else {
            defaults.removeObject(forKey: key)
            await replyFailure(.account)
            return
        }

        // Revalidate the captured credential, then post with that exact
        // credential. Never switch to a new login or present a reauth sheet.
        // /me names only the session's active workspace, so membership of
        // the push's workspace is the Worker's to check on the post.
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForResource = 8
        let session = URLSession(configuration: config)
        defer { session.finishTasksAndInvalidate() }
        let outcome: NotificationReply.Outcome
        do {
            let me = try await EmailAuthService.restore(token: token, baseURL: base, session: session)
            guard me.userID == account, me.login == SessionStore.currentUserID,
                  SessionStore.sessionToken == token, SessionStore.accountID == account else {
                defaults.removeObject(forKey: key)
                await replyFailure(.account)
                return
            }
            var request = URLRequest(url: base.appendingPathComponent("channels/messages"))
            request.httpMethod = "POST"
            request.setValue(token, forHTTPHeaderField: "x-session-token")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(draft.payload)
            let (data, result) = try await session.data(for: request)
            outcome = NotificationReply.outcome(status: (result as? HTTPURLResponse)?.statusCode ?? 0, body: data)
        } catch EmailAuthService.Failure.invalidSession {
            // This sign-in has ended; its drafts go with it.
            outcome = .permanent
        } catch {
            outcome = .transient
        }
        switch outcome {
        case .sent:
            defaults.removeObject(forKey: key)
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [id])
        case .transient:
            // Discarded from the app while this was on its way: nothing to retry.
            await replyFailure(defaults.data(forKey: key) == nil ? .account : .retry(id))
        case .permanent:
            // Another try would be refused the same way, and a data rule's
            // warning needs the app to confirm it: offer the conversation.
            defaults.removeObject(forKey: key)
            await replyFailure(.open(draft))
        }
    }

    func configure(backendBaseURL: URL?) {
        self.backendBaseURL = backendBaseURL
        Task { await refreshAuthorization() }
    }

    func refreshAuthorization() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        authorization = settings.authorizationStatus
        bannersOff = settings.alertSetting == .disabled
        inScheduledSummary = settings.scheduledDeliverySetting == .enabled
        guard PushService.isEnabledInThisBuild else { return }
        // Already granted on a previous launch: re-register without prompting.
        // APNs reissues tokens, and a stale one is a silent no-op — the user
        // simply stops being told anything and never finds out why.
        if authorization == .authorized || authorization == .provisional || authorization == .ephemeral {
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    /// Ask, if it is the right moment and we have not already. Safe to call from
    /// anywhere: everything that would make asking wrong is checked here rather
    /// than at each call site.
    func requestAuthorizationIfEarned() async {
        // The one prompt iOS will ever give us is not spent by a build that
        // cannot deliver anything.
        guard PushService.isEnabledInThisBuild else { return }
        guard !didRequestThisLaunch else { return }
        guard authorization == .notDetermined else { return }
        didRequestThisLaunch = true

        do {
            let granted = try await UNUserNotificationCenter.current()
                .requestAuthorization(options: [.alert, .sound, .badge])
            await refreshAuthorization()
            if granted { UIApplication.shared.registerForRemoteNotifications() }
        } catch {
            await refreshAuthorization()
        }
    }

    /// Turned on from Notifications in You: asked when iOS has not been
    /// asked yet (the person chose to, so no moment is waited for), and
    /// otherwise registered again — a stale or failed registration is the
    /// other reason nothing arrives.
    func turnOn() async {
        guard PushService.isEnabledInThisBuild else { return }
        if authorization == .notDetermined {
            didRequestThisLaunch = true
            let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
            await refreshAuthorization()
            if granted { registration = .registering; UIApplication.shared.registerForRemoteNotifications() }
        } else if authorization == .authorized || authorization == .provisional || authorization == .ephemeral {
            registration = .registering
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    /// Called from the app delegate with the raw token Apple handed us.
    func register(deviceToken data: Data, sessionToken: String?) {
        let token = data.map { String(format: "%02x", $0) }.joined()
        deviceToken = token
        inOrder { await self.upload(token: token, sessionToken: sessionToken) }
    }

    /// After whatever this service already asked the server to do.
    private func inOrder(_ work: @escaping @MainActor () async -> Void) {
        let before = serverWork
        serverWork = Task { @MainActor in
            await before?.value
            await work()
        }
    }

    /// Apple would not give this iPhone a token: said in Notifications,
    /// rather than only in a log nobody reads.
    func registrationFailed(_ error: Error) {
        registration = .failed(error.localizedDescription)
    }

    /// Re-registered on every sign-in too: the token is bound to a person on the
    /// server, and a device that changes hands must stop receiving the previous
    /// account's decisions.
    func registerExistingToken(sessionToken: String?) {
        guard PushService.isEnabledInThisBuild else { return }
        guard let deviceToken else {
            // No token yet this launch: ask Apple, and register() uploads it.
            Task { await refreshAuthorization() }
            return
        }
        inOrder { await self.upload(token: deviceToken, sessionToken: sessionToken) }
    }

    func unregister(sessionToken: String?) async {
        guard let deviceToken, let request = makeRequest(method: "DELETE", token: deviceToken, sessionToken: sessionToken) else {
            return
        }
        inOrder {
            _ = try? await URLSession.shared.data(for: request)
            self.registration = .unregistered
        }
        await serverWork?.value
    }

    /// Read somewhere — on this phone or another device — so what this phone
    /// still shows for it comes down: a conversation's notifications (not
    /// its threads'), or one thread's.
    /// Notifications for these messages, taken down: they were looked at in
    /// Activity, here or on another device.
    nonisolated static func clearDelivered(messageIds: [String]) {
        let wanted = Set(messageIds)
        guard !wanted.isEmpty else { return }
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { list in
            let ids = list.filter { n in
                let info = n.request.content.userInfo
                return info["kind"] as? String == "message" && wanted.contains(info["messageId"] as? String ?? "")
            }.map(\.request.identifier)
            if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
        }
    }

    /// A conversation read elsewhere: its notifications, in that workspace
    /// only — two teams' #general are different conversations.
    ///
    /// `readUpTo`, when the read came from elsewhere: only what was said up to
    /// it. A "read" push can arrive late — Apple delays background pushes —
    /// and taking down everything in the conversation then took down
    /// messages newer than the read, which looked like they never arrived.
    nonisolated static func clearDelivered(channel: String, parentId: String?, orgId: String? = nil, readUpTo: Date? = nil) {
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { list in
            let ids = list.filter { n in
                let info = n.request.content.userInfo
                guard info["kind"] as? String == "message", (info["channel"] as? String) == channel else { return false }
                if let orgId, let theirs = info["orgId"] as? String, theirs != orgId { return false }
                if let readUpTo {
                    let said = (info["at"] as? String).flatMap(PushService.parseDate) ?? n.date
                    if said > readUpTo { return false }
                }
                let reply = info["parentId"] as? String
                return parentId == nil ? (reply == nil || reply?.isEmpty == true) : reply == parentId
            }.map(\.request.identifier)
            if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
        }
    }

    nonisolated static func parseDate(_ text: String) -> Date? {
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return withFraction.date(from: text) ?? ISO8601DateFormatter().date(from: text)
    }

    func setBadge(_ count: Int) {
        UNUserNotificationCenter.current().setBadgeCount(max(0, count))
    }

    private func upload(token: String, sessionToken: String?) async {
        // Signed out: registered on the next sign-in (registerExistingToken).
        guard let request = makeRequest(method: "POST", token: token, sessionToken: sessionToken) else { return }
        registration = .registering
        // A failure here means notifications quietly do not arrive. The next
        // launch re-registers, and Notifications says so meanwhile.
        do {
            let (_, response) = try await URLSession.shared.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            registration = (200...299).contains(status)
                ? .registered
                : .failed(String(localized: "The server answered \(status)."))
        } catch {
            registration = .failed(error.localizedDescription)
        }
    }

    private func makeRequest(method: String, token: String, sessionToken: String?) -> URLRequest? {
        guard let backendBaseURL, let sessionToken, !sessionToken.isEmpty else { return nil }
        var request = URLRequest(url: backendBaseURL.appending(path: "devices"))
        request.httpMethod = method
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(sessionToken, forHTTPHeaderField: "x-session-token")
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "deviceToken": token,
            "environment": PushService.environment,
        ])
        return request
    }

    /// A TestFlight or App Store build talks to production APNs; a build from
    /// Xcode talks to the sandbox. Sending to the wrong one fails with
    /// BadDeviceToken, which looks exactly like a bug in the code.
    private static var environment: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }
}

extension PushService: UNUserNotificationCenterDelegate {
    /// Show the banner even in the foreground. The feed is a queue, not a
    /// conversation — a decision arriving while you are looking at another one
    /// is exactly what you want to know about.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        // .list too: shown in the foreground, it is still kept in
        // Notification Center for later, as one that arrived in the
        // background would be.
        completionHandler([.banner, .list, .sound, .badge])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        if response.actionIdentifier == Action.reply || response.actionIdentifier == Action.retry ||
            response.notification.request.content.categoryIdentifier == Action.failed {
            Task { @MainActor in
                defer { completionHandler() }
                await self.handleReply(response)
            }
            return
        }
        let info = response.notification.request.content.userInfo
        // A message's notification carries its place, not a card: opening
        // the feed for it left you on Home with nothing to show. A card's
        // carries its workspace, which may not be the one on screen.
        let message = MessageTarget(info)
        let app = AppTarget(info)
        let card = CardTarget(info)
        Task { @MainActor in
            if let app { PushService.shared.pendingApp = app } else if let message { PushService.shared.pendingMessage = message } else if let card { PushService.shared.pendingCard = card }
        }
        // Answered immediately rather than inside the hop: the system wants to
        // know we handled the tap, not to wait for the feed to scroll.
        completionHandler()
    }
}
