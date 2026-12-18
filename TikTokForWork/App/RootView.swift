import SwiftUI

struct RootView: View {
    var launchFinished = true
    @EnvironmentObject private var appState: AppState
    @ObservedObject private var updates = AppUpdateService.shared
    /// Signed out by a workspace's login rules: said once, on the way out.
    @State private var policyNotice = false

    var body: some View {
        Group {
            if appState.isAwaitingAIConsent {
                AIDataConsentView { appState.resolveAIConsent($0) }
            } else if appState.needsWorkspaceSelection {
                WorkspaceSwitcherSheet(requiresSelection: true)
            } else if appState.isShowingSavedFeed || (appState.isAuthenticated && appState.currentUser != nil) {
                AppShell(launchFinished: launchFinished)
            } else if appState.restoreStatus == .accountOffline {
                VStack(spacing: 12) {
                    Text("Offline").foregroundStyle(Theme.Colors.textSecondary)
                    Button("Try again") { Task { await appState.retrySessionRestore() } }
                }
                .font(Theme.TypeScale.caption)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if appState.isBootstrapping || appState.restoreStatus == .checkingAccount {
                ProgressView("Restoring session…")
                    .tint(Theme.Colors.accent)
                    .font(Theme.TypeScale.caption)
                    .foregroundStyle(Theme.Colors.textSecondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, Theme.Spacing.screen)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                OnboardingView()
            }
        }
        .appBackground()
        .onReceive(NotificationCenter.default.publisher(for: .sessionPolicyEnded)) { _ in
            guard appState.isAuthenticated else { return }
            appState.signOut()
            policyNotice = true
        }
        .modifier(AppUpdatePrompts(updates: updates, offerAllowed: appState.isAuthenticated && !appState.isBootstrapping))
        // A moment after launch, so it never lands on top of the first screen
        // while it is still arriving.
        .task {
            try? await Task.sleep(for: .seconds(2))
            await updates.check(backend: appState.backendBaseURL)
        }
        .alert("Sign in again", isPresented: $policyNotice) {
            Button("OK", role: .cancel) {}
        } message: {
            Text("This workspace's login rules ask you to sign in again.")
        }
    }
}

#Preview {
    RootView()
        .environmentObject(AppState())
}
