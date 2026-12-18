import SwiftUI
import UIKit

struct AppShell: View {
    let launchFinished: Bool
    @EnvironmentObject private var appState: AppState
    @EnvironmentObject private var push: PushService
    @State private var tab: AppTab = .home
    @State private var announcedRestore = false
    /// Home as cards, or as Slack's list of channels.
    @AppStorage("home.list") private var homeList = false
    @State private var showCompose = false
    @State private var showHistory = false
    @State private var captureMode: CaptureMode?
    @State private var hasCaptured = false
    @StateObject private var composer = FeedViewModel()
    @StateObject private var chat = ChatStore()
    @State private var deliveryError: String?
    @State private var sentMessage: String?
    @State private var pendingSentMessage: String?
    /// The daily report, offered once after sign-in to someone without one.
    @State private var offerDailyReport = false
    /// A tapped card's workspace could not be opened.
    @State private var cardUnavailable = false
    @FocusState private var promptFocused: Bool

    var body: some View {
        // Physical stack sizing gives every nested NavigationStack its full
        // usable height. Parent overlays used to cover the detail actions.
        VStack(spacing: 0) {
            Group {
                switch appState.isShowingSavedFeed ? AppTab.home : tab {
                case .home:
                    if homeList && appState.restoreStatus == nil {
                        ChatHomeView(store: chat, mode: .home) { search in
                            AnyView(HomeHeader(service: appState.cardService, list: $homeList, onSearch: search, onProfile: { tab = .you }))
                        }
                    } else {
                        FeedView(list: appState.restoreStatus == nil ? $homeList : .constant(false), onProfile: { tab = .you })
                    }
                case .dms: ChatHomeView(store: chat, mode: .dms)
                case .activity: ChatHomeView(store: chat, mode: .activity)
                case .you: YouView(chat: chat) { showCompose = true }
                }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
            if tab == .home && (!homeList || appState.restoreStatus != nil) {
                promptBar
                    .opacity(appState.restoreStatus == nil ? 1 : 0)
                    .disabled(appState.restoreStatus != nil)
                    .accessibilityHidden(appState.restoreStatus != nil)
            }
            AppTabBar(selection: $tab, dmBadge: chat.unreadDMs, activityBadge: chat.unreadInbox) { promptFocused = false; showCompose = true }
                .disabled(appState.isShowingSavedFeed)
                .opacity(appState.isShowingSavedFeed ? 0.45 : 1)
                .overlay(alignment: .top) {
                    if let restoreMessage {
                        restorePill(restoreMessage)
                            .allowsHitTesting(canRetryRestore)
                            .alignmentGuide(.top) { $0[.bottom] + 4 }
                    }
                }
        }
        .background(Theme.Colors.surface)
        .tint(Theme.Colors.accent)
        .onChange(of: launchFinished && restoreMessage != nil, initial: true) { _, visible in
            guard visible, !announcedRestore, let restoreMessage else { return }
            announcedRestore = true
            UIAccessibility.post(notification: .announcement, argument: restoreMessage)
        }
        .sheet(isPresented: $showCompose, onDismiss: {
            if let message = pendingSentMessage { sentMessage = message; pendingSentMessage = nil }
        }) {
            RequestComposerView(model: composer) { _ in
                showCompose = false
                pendingSentMessage = appState.isGuest ? String(localized: "Created in the demo. You can follow the request in History.") : String(localized: "Request queued. You can follow delivery and the outcome in History.")
            }
        }
        .sheet(isPresented: $offerDailyReport) {
            DailyReportSetupView(firstRun: true).environmentObject(appState)
        }
        .sheet(isPresented: $showHistory) {
            NavigationStack { RequestHistoryView().toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { showHistory = false } } } }
        }
        .fullScreenCover(item: $captureMode, onDismiss: {
            if hasCaptured { hasCaptured = false; showCompose = true }
        }) { mode in
            CaptureView(mode: mode) { text, video in composer.useCapture(text: text, video: video); hasCaptured = true }
        }
        .task(id: appState.activeSessionID) {
            guard appState.isAuthenticated else { return }
            composer.bind(to: appState)
            guard !appState.isGuest else { return }
            await appState.refreshWorkspaceMembers()
            await offerDailyReportIfNeeded()
            while !Task.isCancelled {
                await appState.cardService.syncGitHubStatus(githubService: appState.githubService)
                try? await Task.sleep(for: .seconds(30))
            }
        }
        .onChange(of: appState.restoreStatus) { _, status in
            if status == nil && appState.connectionState == .connected {
                Task { await offerDailyReportIfNeeded() }
            }
        }
        .task(id: "\(appState.isAuthenticated)|\(appState.currentUser?.id ?? "")|\(appState.currentUser?.teamID ?? "")") {
            chat.bind(appState)
            guard appState.isAuthenticated, !appState.isGuest else { return }
            // Badges and the channel names in Activity, whichever tab is showing.
            await chat.loadLists([.overview, .channels, .inbox])
        }
        .onChange(of: appState.currentUser?.teamID) { _, _ in
            composer.teamChanged(appState: appState)
        }
        // A notification: its workspace, then its conversation or its card.
        // Also on appearing, for the tap that launched the app.
        .onChange(of: push.pendingCard) { _, _ in Task { await openTappedCard() } }
        .onChange(of: push.pendingMessage) { _, _ in Task { await openTappedMessage() } }
        .onChange(of: push.pendingApp) { _, _ in Task { await openTappedApp() } }
        .onChange(of: appState.isAuthenticated, initial: true) { _, authenticated in
            if authenticated { Task { await openTappedMessage(); await openTappedCard(); await openTappedApp() } }
        }
        .alert("That card is no longer available", isPresented: $cardUnavailable) {
            Button("OK", role: .cancel) {}
        } message: { Text("It may have been deleted, or you are no longer in its workspace.") }
        .onReceive(appState.webSocketService.$deliveryError) { if let message = $0 { composer.restoreRejectedDraft(appState: appState); deliveryError = message } }
        .alert("Delivery needs attention", isPresented: Binding(get: { deliveryError != nil }, set: { if !$0 { deliveryError = nil } })) {
            Button("OK") { deliveryError = nil; appState.webSocketService.clearDeliveryError() }
        } message: { Text(deliveryError ?? "") }
        .alert(appState.isGuest ? String(localized: "Demo request created") : String(localized: "Request queued"), isPresented: Binding(get: { sentMessage != nil }, set: { if !$0 { sentMessage = nil } })) {
            Button("View history") { sentMessage = nil; showHistory = true }
            Button("OK", role: .cancel) { sentMessage = nil }
        } message: { Text(sentMessage ?? "") }
    }

    private var restoreMessage: String? {
        switch appState.restoreStatus {
        case .checkingAccount: String(localized: "Restoring session…")
        case .joiningWorkspace: String(localized: "Connecting…")
        case .accountOffline, .workspaceOffline: String(localized: "Offline")
        case nil: nil
        }
    }

    private var canRetryRestore: Bool {
        appState.restoreStatus == .accountOffline ||
            appState.restoreStatus == .workspaceOffline
    }

    private func restorePill(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: canRetryRestore ? "wifi.slash" : "arrow.triangle.2.circlepath")
                .foregroundStyle(Theme.Colors.accent)
                .accessibilityHidden(true)
            Text(message)
                .foregroundStyle(Theme.Colors.textPrimary)
            if canRetryRestore {
                Button("Try again") { Task { await appState.retrySessionRestore() } }
                    .font(.caption.weight(.semibold))
                    .disabled(appState.connectionState == .connecting)
                    .padding(.leading, 4)
                    .frame(minHeight: 44)
            }
        }
        .font(Theme.TypeScale.caption)
        .padding(.horizontal, 12)
        .frame(minHeight: 32)
        .glassCapsule()
        .padding(.horizontal, Theme.Spacing.screen)
        .transaction { $0.animation = nil }
    }

    @MainActor private func openTappedMessage() async {
        guard appState.isAuthenticated, let target = push.pendingMessage, !appState.isGuest else { return }
        push.pendingMessage = nil
        if let org = target.orgId, org != appState.currentUser?.teamID {
            // Not a workspace this account is in any more: nothing to open.
            guard (try? await appState.switchToJoinedTeam(org)) != nil, appState.currentUser?.teamID == org else { return }
        }
        // A tap that launched the app can come before the chat is bound.
        chat.bind(appState)
        tab = .activity
        chat.pendingOpen = target
    }

    /// Open the App in the notification's workspace. YouView owns the native
    /// Harness navigation destination and then opens the record detail.
    @MainActor private func openTappedApp() async {
        guard appState.isAuthenticated, let target = push.pendingApp, !appState.isGuest else { return }
        if target.orgId != appState.currentUser?.teamID {
            guard (try? await appState.switchToJoinedTeam(target.orgId)) != nil,
                  appState.currentUser?.teamID == target.orgId else {
                if push.pendingApp == target { push.pendingApp = nil }
                return
            }
        }
        guard push.pendingApp == target else { return }
        tab = .you
    }

    /// A card's notification: its workspace first, then Home's cards, where
    /// the feed opens the card once it has arrived (#376).
    @MainActor private func openTappedCard() async {
        guard appState.isAuthenticated, let target = push.pendingCard else { return }
        guard !appState.isGuest else { push.pendingCard = nil; return }
        if let org = target.orgId, org != appState.currentUser?.teamID {
            let session = appState.activeSessionID
            guard (try? await appState.switchToJoinedTeam(org)) != nil, appState.currentUser?.teamID == org,
                  appState.activeSessionID == session else {
                // Not a workspace this account is in any more, or another
                // sign-in since: nothing of this one to open.
                if push.pendingCard == target { push.pendingCard = nil; cardUnavailable = appState.activeSessionID == session }
                return
            }
        }
        guard push.pendingCard == target else { return }
        homeList = false
        tab = .home
    }

    /// The phone's part of onboarding: once per person and workspace on this
    /// phone, someone with no daily report yet is asked when theirs should be
    /// drafted. Asked once — "Later" is an answer, and You has it after that.
    @MainActor private func offerDailyReportIfNeeded() async {
        guard appState.isAuthenticated, !appState.isGuest, appState.restoreStatus == nil,
              let me = appState.currentUser?.id,
              let org = appState.currentUser?.teamID, !org.isEmpty,
              let base = appState.backendBaseURL else { return }
        let key = "dailyReportOffered:\(org):\(me)"
        guard !UserDefaults.standard.bool(forKey: key) else { return }
        guard let routines = try? await DailyReportService.routines(orgId: org, backendBaseURL: base) else { return }
        UserDefaults.standard.set(true, forKey: key)
        if !routines.contains(where: { DailyReportService.Part(rawValue: $0.kind) != nil }) { offerDailyReport = true }
    }

    private var promptBar: some View {
        HStack(spacing: 10) {
            Menu {
                Button("New request", systemImage: "square.and.pencil") { promptFocused = false; showCompose = true }
                Button("Speak", systemImage: "mic") { promptFocused = false; captureMode = .dictation }
            } label: {
                Image(systemName: "plus").font(.system(size: 20, weight: .regular)).foregroundStyle(Theme.Colors.textSecondary)
                    .frame(width: 36, height: 36).glassCircle()
            }.accessibilityLabel("Add to request")
            TextField("Ask anything…", text: $composer.sourceText, axis: .vertical)
                .font(.system(size: 15)).lineLimit(1...3).focused($promptFocused).submitLabel(.done)
                .onSubmit { promptFocused = false; showCompose = true }
            Button { promptFocused = false; captureMode = .dictation } label: {
                Image(systemName: "mic").font(.system(size: 21)).foregroundStyle(Theme.Colors.textSecondary).frame(width: 28, height: 40)
            }.accessibilityLabel("Dictate")
            Button { promptFocused = false; showCompose = true } label: {
                Image(systemName: "paperplane").font(.system(size: 19)).foregroundStyle(Theme.Colors.ctaText)
                    .frame(width: 36, height: 36).background(Theme.Colors.ctaFill, in: Circle())
            }.accessibilityLabel("Review request").disabled(composer.sourceText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .buttonStyle(.plain)
        .padding(5).padding(.trailing, 1)
        .glassCapsule(interactive: true)
        .padding(.horizontal, 20).padding(.top, 8).padding(.bottom, 6)
    }
}
