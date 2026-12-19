import Combine
import Foundation

@MainActor
final class AppState: ObservableObject {
    @Published var currentUser: User?
    /// Mirrored from the socket so views can observe it. `webSocketService` is a
    /// plain property of this object, so SwiftUI never hears about its own
    /// changes — which is why the connection dot used to be stale as often as
    /// it was wrong.
    @Published private(set) var connectionState: ConnectionState = .offline
    /// Mirrored for the same reason as `connectionState`: `cardService` is a
    /// plain property, so SwiftUI never hears it change.
    @Published private(set) var pendingCount = 0
    /// Who is at the app now, by login — the relay's word, for "@" to show.
    @Published private(set) var onlineLogins: Set<String> = []
    @Published var isAuthenticated = false
    @Published private(set) var isBootstrapping = true

    enum RestoreStatus: Equatable {
        case checkingAccount
        case accountOffline
        case joiningWorkspace
        case workspaceOffline
    }

    @Published private(set) var restoreStatus: RestoreStatus?
    @Published private(set) var needsWorkspaceSelection = false
    var isShowingSavedFeed: Bool { !isAuthenticated && currentUser != nil && restoreStatus != nil }
    private var restoreRetry: Task<Void, Never>?
    private var restoreConnectionWatch: AnyCancellable?
    @Published var organization = OrganizationGraph(nodes: [], edges: [])
    @Published private(set) var workspaceMembers: [WorkspaceMember] = []
    @Published private(set) var membersLoading = false
    @Published private(set) var membersError: String?
    /// What the team calls itself, when it has said. Read with the members.
    @Published private(set) var workspaceName: String?
    @Published private(set) var canRenameWorkspace = false

    var workspaceDisplayName: String {
        if isGuest { return String(localized: "Demo workspace") }
        if let workspaceName, !workspaceName.isEmpty { return workspaceName }
        guard let id = currentUser?.teamID, !id.isEmpty else { return String(localized: "Workspace") }
        // A repository is its own name; a workspace handed out at sign-up
        // is an id nobody should read.
        return id.contains("/") ? id : String(localized: "Your workspace")
    }

    /// The name just given to the workspace on screen.
    func noteWorkspaceName(_ name: String) {
        workspaceName = name
    }

    /// Switch only after the server accepts an invite. Keep the same login
    /// session so the shell's unsent draft survives; discard old relay events.
    func switchToJoinedTeam(_ orgID: String) async throws {
        guard isAuthenticated, var user = currentUser, let token = SessionStore.sessionToken, let base = backendBaseURL, !isGuest else { return }
        let members = try await WorkspaceMemberService.fetch(orgID: orgID, baseURL: base, sessionToken: token)
        guard currentUser == user, SessionStore.sessionToken == token else { return }
        restoreStatus = nil
        webSocketService.disconnect()
        webSocketService.clearPendingEvents()
        cardService.reset()
        // Positions are the workspace's: another team's reads must not hide
        // this one's new cards from the badge.
        AppReads.shared.reset()
        user.teamID = orgID; currentUser = user; SessionStore.orgId = orgID
        ShareSession.publish(token: token, org: orgID, base: base)
        needsWorkspaceSelection = false
        workspaceMembers = members
        workspaceName = nil; canRenameWorkspace = false
        let named = try? await TeamService.teamName(orgId: orgID, backendBaseURL: base, sessionToken: token)
        guard currentUser == user, SessionStore.sessionToken == token else { return }
        if let named { workspaceName = named.name; canRenameWorkspace = named.canRename }
        organization = OrganizationGraph(nodes: members.map { OrgNode(id: $0.id, kind: .person, label: "\($0.name) · \($0.role)") }, edges: [])
        // "How I work" is per workspace: the one you wrote for the team you
        // are leaving must not ride along. The new team's snapshot brings
        // the one you wrote there, if any.
        userContext = ""
        cardService.setActiveUser(user.id)
        cardService.adoptOrganization(orgID, cacheScope: cacheScope(for: user, accountID: SessionStore.accountID, token: token))
        try await webSocketService.connect(urlString: relayURL, userId: user.id, orgId: orgID, sessionToken: token)
    }

    func refreshWorkspaceMembers() async {
        let generation = sessionGeneration
        if isGuest { workspaceMembers = DemoWorkspace.members; return }
        guard let orgID = currentUser?.teamID, !orgID.isEmpty, let base = backendBaseURL,
              let token = SessionStore.sessionToken else { return }
        membersLoading = true
        do {
            let members = try await WorkspaceMemberService.fetch(orgID: orgID, baseURL: base, sessionToken: token)
            guard generation == sessionGeneration, !isGuest, currentUser?.teamID == orgID,
                  SessionStore.sessionToken == token else { return }
            workspaceMembers = members
            let named = try? await TeamService.teamName(orgId: orgID, backendBaseURL: base, sessionToken: token)
            guard generation == sessionGeneration, currentUser?.teamID == orgID else { return }
            if let named { workspaceName = named.name; canRenameWorkspace = named.canRename }
            // A joined team that is not the GitHub repository has no repo
            // graph to load, so its members are the teammates list.
            if githubService.connection?.repository != orgID {
                organization = OrganizationGraph(nodes: members.map { OrgNode(id: $0.id, kind: .person, label: "\($0.name) · \($0.role)") }, edges: [])
            }
            membersError = nil
        } catch {
            guard generation == sessionGeneration, !isGuest, currentUser?.teamID == orgID,
                  SessionStore.sessionToken == token else { return }
            if let error = error as? WorkspaceMemberService.ServiceError {
                switch error {
                case .httpStatus(401):
                    signOut()
                    return
                // A GitHub join can establish membership. While that join is
                // in flight, only the relay can say the workspace is lost.
                case .httpStatus(403) where githubService.connection == nil || connectionState == .connected:
                    requireWorkspaceSelection()
                    return
                default:
                    break
                }
            }
            membersError = String(localized: "Could not load teammates. Try again.")
        }
        membersLoading = false
    }

    func resetDemoWorkspace() {
        guard isGuest else { return }
        workspaceMembers = DemoWorkspace.members
        organization = DemoWorkspace.organization
        currentUser = User(id: DemoWorkspace.userID, name: String(localized: "You"), role: String(localized: "Demo member"), teamID: DemoWorkspace.id, githubUsername: nil)
        cardService.activateDemo(cardsByUser: DemoWorkspace.cards(), userID: DemoWorkspace.userID)
    }
    @Published var language: AppLanguage = {
        AppLanguage(rawValue: UserDefaults.standard.string(forKey: "appLanguage") ?? "system") ?? .system
    }() {
        didSet { applyLanguage() }
    }

    @Published var appearance: AppAppearance = {
        AppAppearance(rawValue: UserDefaults.standard.string(forKey: "appAppearance") ?? "system") ?? .system
    }() {
        didSet { UserDefaults.standard.set(appearance.rawValue, forKey: "appAppearance") }
    }

    private func applyLanguage() {
        UserDefaults.standard.set(language.rawValue, forKey: "appLanguage")
        if let code = language.locale?.identifier {
            UserDefaults.standard.set([code], forKey: "AppleLanguages")
        } else {
            UserDefaults.standard.removeObject(forKey: "AppleLanguages")
        }
        // Point Bundle.main at the chosen .lproj so the string catalog switches
        // live — SwiftUI's \.locale does not re-resolve catalog lookups.
        Bundle.setAppLanguage(language.locale?.identifier)
        // The server composes every notification, so it has to know too.
        Task { await syncLanguageToBackend() }
    }

    /// Mirror the reader language to the Worker, which writes every
    /// notification — push, web push, email — in it. A guest has no session
    /// and nothing to mirror to.
    func syncLanguageToBackend() async {
        guard isAuthenticated, !isGuest, let base = backendBaseURL else { return }
        await ProfileService.setLocale(readerLanguageCode, backendBaseURL: base)
    }

    /// Take the account's language when another device changed it. The
    /// screens can be in five languages; a reader language beyond them still
    /// reaches cards and notifications, and the screens stay as they are.
    func adoptAccountLanguage() async {
        guard isAuthenticated, !isGuest, let base = backendBaseURL,
              let code = await ProfileService.locale(backendBaseURL: base) else { return }
        let primary = String(code.lowercased().split(whereSeparator: { $0 == "-" || $0 == "_" }).first ?? "")
        guard primary != language.readerLanguageCode,
              let chosen = AppLanguage(rawValue: primary), chosen != .system else { return }
        language = chosen
    }

    /// The reader language to send to the AI for card generation.
    var readerLanguageCode: String { language.readerLanguageCode }

    let cardService = DecisionCardService()
    let githubService = GitHubService()
    let webSocketService = WebSocketService()
    let aiService = AIService()
    let networkMonitor = NetworkMonitor()

    let relayURL = AppConfig.relayURL
    private var sessionGeneration = UUID()
    @Published private(set) var isAwaitingAIConsent = false
    private var consentContinuation: CheckedContinuation<Bool, Never>?
    private let accountSession: URLSession
    private let accountToken: () -> String?
    var activeSessionID: UUID { sessionGeneration }

    var backendBaseURL: URL? {
        BackendURL.httpBase(from: relayURL)
    }

    init(startServices: Bool = true, accountSession: URLSession = .shared, accountToken: @escaping () -> String? = { SessionStore.sessionToken }) {
        self.accountSession = accountSession
        self.accountToken = accountToken
        // didSet does not fire for the initial value, so apply the saved
        // language before the first view renders.
        Bundle.setAppLanguage(language.locale?.identifier)
        cardService.attach(webSocketService: webSocketService)
        cardService.onContextReceived = { [weak self] text in self?.userContext = text }
        cardService.onCachedFeedExpired = { [weak self] in
            guard let self, !self.isAuthenticated else { return }
            self.currentUser = nil
        }
        webSocketService.$state.assign(to: &$connectionState)
        cardService.$pendingCount.assign(to: &$pendingCount)
        webSocketService.$onlineUserIDs.assign(to: &$onlineLogins)
        restoreConnectionWatch = webSocketService.$state
            .receive(on: DispatchQueue.main)
            .sink { [weak self] state in self?.restoreConnectionChanged(state) }
        networkMonitor.onBecameOnline = { [weak self] in
            self?.resumeConnectivity()
        }
        if startServices { networkMonitor.start() }
        githubService.onRepositoryChanged = { [weak self] in
            Task { @MainActor in
                await self?.handleRepositoryChanged()
            }
        }
        if startServices { Task { await bootstrapBackend() } }
        else { isBootstrapping = false }
    }

    /// Replace onboarding with the disclosure before creating any workspace UI.
    /// This also works during cold-launch session restoration, without depending
    /// on a UIKit modal presenter or on the sign-in sheet's dismissal animation.
    ///
    /// Asked once per sign-in. Asking on every cold launch, with "Not now"
    /// signing out — which takes the phone off push — left people who
    /// declined a repeated prompt with no notifications at all.
    private func requestAIConsent(sessionToken: String?) async -> Bool {
        resolveAIConsent(false)
        if let sessionToken, !sessionToken.isEmpty,
           SessionStore.aiConsentSession == SessionStore.consentMark(forSessionToken: sessionToken) {
            return true
        }
        return await withCheckedContinuation { continuation in
            consentContinuation = continuation
            isAwaitingAIConsent = true
        }
    }

    func resolveAIConsent(_ allowed: Bool) {
        let continuation = consentContinuation
        consentContinuation = nil
        isAwaitingAIConsent = false
        continuation?.resume(returning: allowed)
    }

    func bootstrapBackend() async {
        defer { isBootstrapping = false }

        SubscriptionService.shared.configure()
        guard let backendBaseURL else { return }
        aiService.configure(backendBaseURL: backendBaseURL)
        PushService.shared.configure(backendBaseURL: backendBaseURL)
        await restoreSessionIfNeeded()
    }

    func resumeConnectivity() {
        cardService.discardExpiredCachedFeed()
        if restoreStatus == .accountOffline {
            Task { await restoreSessionIfNeeded() }
        } else {
            webSocketService.reconnectIfNeeded()
        }
    }

    func retrySessionRestore() async {
        if restoreStatus == .workspaceOffline || (isAuthenticated && connectionState == .offline) {
            webSocketService.reconnectIfNeeded()
        } else {
            await restoreSessionIfNeeded()
        }
    }

    private func restoreSessionIfNeeded() async {
        guard !isGuest, restoreStatus != .checkingAccount,
              let token = SessionStore.sessionToken, let backendBaseURL else { return }
        let isEmail = SessionStore.hasSavedEmailSession
        guard isEmail || (SessionStore.hasSavedGitHubSession && githubService.restoreSavedSession()) else { return }
        let generation = sessionGeneration
        let savedLogin = SessionStore.currentUserID
        let savedAccount = SessionStore.accountID
        let savedTeam = SessionStore.orgId

        restoreRetry?.cancel()
        restoreRetry = nil
        restoreStatus = .checkingAccount
        let sessionMark = SessionStore.consentMark(forSessionToken: token)
        // The saved consent binds the local identity to this sign-in. The
        // cache independently binds the cards to that session and workspace.
        if !isAuthenticated, currentUser == nil,
           let savedLogin, isEmail || savedLogin == githubService.connection?.username,
           let savedTeam, let savedAccount, isEmail || savedAccount == SessionStore.githubUserId,
           SessionStore.aiConsentSession == sessionMark {
            cardService.setActiveUser(savedLogin)
            let scope = CardCache.Scope(orgID: savedTeam, accountID: savedAccount, login: savedLogin, sessionMark: sessionMark)
            if cardService.adoptOrganization(savedTeam, cacheScope: scope) {
                currentUser = User(id: savedLogin, name: Self.readableLogin(savedLogin), role: "Member", teamID: savedTeam,
                                   githubUsername: isEmail ? nil : savedLogin)
                isBootstrapping = false
            }
        }

        do {
            if isEmail {
                let restored = try await EmailAuthService.restore(token: token, baseURL: backendBaseURL)
                guard generation == sessionGeneration, SessionStore.sessionToken == token else { return }
                guard Self.matchesSavedIdentity(login: restored.login, accountID: restored.userID,
                                                savedLogin: savedLogin, savedAccountID: savedAccount) else {
                    signOut()
                    return
                }
                await activateEmailSession(login: restored.login, orgId: restored.workspace(restoring: savedTeam), name: nil,
                                           sessionToken: token, accountID: restored.userID, restoring: true)
            } else {
                try await githubService.validateSavedSession()
                guard generation == sessionGeneration, SessionStore.sessionToken == token else { return }
                guard let connection = githubService.connection, let accountID = SessionStore.githubUserId,
                      Self.matchesSavedIdentity(login: connection.username, accountID: accountID,
                                                savedLogin: savedLogin, savedAccountID: savedAccount) else {
                    signOut()
                    return
                }
                // The joined workspace can differ from the linked repository.
                // Join it directly and let the relay check membership there.
                await activateGitHubSession(connection: connection, restoringWorkspace: savedTeam ?? connection.repository)
            }
        } catch {
            guard generation == sessionGeneration, SessionStore.sessionToken == token, !Task.isCancelled else { return }
            if case EmailAuthService.Failure.invalidSession = error {
                signOut()
            } else if (error as? GitHubServiceError)?.requiresSignInToRestore == true {
                signOut()
            } else {
                restoreStatus = .accountOffline
                if networkMonitor.isOnline {
                    restoreRetry = Task { [weak self] in
                        try? await Task.sleep(for: .seconds(10))
                        guard !Task.isCancelled, let self else { return }
                        self.restoreRetry = nil
                        if self.networkMonitor.isOnline { await self.restoreSessionIfNeeded() }
                    }
                }
            }
        }
    }

    nonisolated static func matchesSavedIdentity(login: String, accountID: String, savedLogin: String?, savedAccountID: String?) -> Bool {
        (savedLogin == nil || savedLogin == login) && (savedAccountID == nil || savedAccountID == accountID)
    }

    private func restoreConnectionChanged(_ state: ConnectionState) {
        guard webSocketService.state == state else { return }
        cardService.discardExpiredCachedFeed()
        if case .refused = state {
            switch webSocketService.accessLoss {
            case .signInRequired:
                signOut()
                return
            case .membershipRevoked:
                requireWorkspaceSelection()
                return
            case nil:
                break
            }
        }
        guard restoreStatus == .joiningWorkspace || restoreStatus == .workspaceOffline else { return }
        switch state {
        case .connected:
            restoreStatus = nil
        case .refused:
            cardService.reset()
            restoreStatus = nil
        case .offline:
            restoreStatus = .workspaceOffline
        case .connecting:
            break
        }
    }

    private func requireWorkspaceSelection() {
        guard isAuthenticated, var user = currentUser else { return }
        finishRestore()
        webSocketService.disconnect()
        cardService.reset()
        AppReads.shared.reset()
        user.teamID = nil
        currentUser = user
        SessionStore.orgId = nil
        ShareSession.clear()
        organization = OrganizationGraph(nodes: [], edges: [])
        workspaceMembers = []
        workspaceName = nil; canRenameWorkspace = false
        membersLoading = false
        membersError = nil
        userContext = ""
        needsWorkspaceSelection = true
    }

    private func cacheScope(for user: User, accountID: String?, token: String?) -> CardCache.Scope? {
        guard let orgID = user.teamID, !orgID.isEmpty, let accountID, let token else { return nil }
        return .init(orgID: orgID, accountID: accountID, login: user.id, sessionMark: SessionStore.consentMark(forSessionToken: token))
    }

    static func user(from connection: GitHubConnection) -> User {
        User(
            id: connection.username,
            name: connection.username,
            role: "Member",
            teamID: connection.repository,
            githubUsername: connection.username
        )
    }

    /// What this user told their AI about how they work. Kept locally so it can
    /// ride along with every routing request, and mirrored to the relay so it
    /// survives a reinstall.
    @Published var userContext: String = UserDefaults.standard.string(forKey: "userContext") ?? "" {
        didSet { UserDefaults.standard.set(userContext, forKey: "userContext") }
    }

    func publishUserContext() async {
        await webSocketService.publishContext(userContext)
    }

    /// Whether the current session is a look-around guest (no GitHub sign-in).
    @Published private(set) var isGuest = false

    /// An isolated sample workspace. Demo requests and actions remain in memory;
    /// no relay or connected external tool receives them.
    func activateGuestSession() {
        sessionGeneration = UUID()
        finishRestore()
        webSocketService.disconnect()
        webSocketService.clearPendingEvents()
        cardService.reset()
        ShareSession.clear()
        isGuest = true
        organization = DemoWorkspace.organization
        workspaceMembers = DemoWorkspace.members
        membersError = nil
        membersLoading = false
        let guest = User(id: DemoWorkspace.userID, name: String(localized: "You"), role: String(localized: "Demo member"), teamID: DemoWorkspace.id, githubUsername: nil)
        cardService.activateDemo(cardsByUser: DemoWorkspace.cards(), userID: guest.id)
        currentUser = guest
        isAuthenticated = true
    }

    /// A relay login as something to put on a screen: "u:mai@honmaru.jp"
    /// becomes "mai". Only a fallback — the name the person typed wins.
    nonisolated static func readableLogin(_ login: String) -> String {
        var value = login
        for prefix in ["u:", "email:"] where value.hasPrefix(prefix) {
            value = String(value.dropFirst(prefix.count))
        }
        return value.split(separator: "@").first.map(String.init) ?? value
    }

    /// Signed in with an email code. Same shape as a GitHub session minus the
    /// repository: the org comes from the server, and the person's teammates
    /// are whoever else is in it rather than a repo's collaborators.
    func activateEmailSession(login: String, orgId: String?, name: String?, sessionToken: String? = nil, accountID: String? = nil, restoring: Bool = false) async {
        guard let token = sessionToken ?? SessionStore.sessionToken, !token.isEmpty, !login.isEmpty else { return }
        let needsWorkspaceSelection = restoring && orgId == nil
        let orgId = orgId ?? ""
        sessionGeneration = UUID()
        let generation = sessionGeneration
        if !restoring { finishRestore() }
        webSocketService.disconnect()
        guard await requestAIConsent(sessionToken: token), generation == sessionGeneration else {
            if generation == sessionGeneration { signOut() }
            return
        }
        // Kept only once this sign-in is still the current one: a sign-out
        // while the question was open must not leave a grant behind.
        SessionStore.aiConsentSession = SessionStore.consentMark(forSessionToken: token)
        if currentUser?.id != login { webSocketService.clearPendingEvents() }
        // The code verification just issued this token. Clearing the old
        // GitHub identity must preserve it, while cancelling old OAuth work.
        githubService.disconnect(clearStoredSession: false)
        SessionStore.sessionToken = token
        SessionStore.currentUserID = login
        SessionStore.orgId = orgId
        ShareSession.publish(token: token, org: orgId, base: backendBaseURL)
        SessionStore.accountID = accountID
        isGuest = false
        organization = OrganizationGraph(nodes: [], edges: [])
        workspaceMembers = []
        workspaceName = nil; canRenameWorkspace = false
        membersLoading = false
        membersError = nil
        let display = name?.trimmingCharacters(in: .whitespacesAndNewlines)
        let user = User(id: login, name: display.flatMap { $0.isEmpty ? nil : $0 } ?? AppState.readableLogin(login), role: "Member", teamID: orgId.isEmpty ? nil : orgId, githubUsername: nil)
        self.needsWorkspaceSelection = needsWorkspaceSelection
        await openWorkspace(user: user, token: token, accountID: accountID, restoring: restoring)
        guard generation == sessionGeneration else { return }
        PushService.shared.registerExistingToken(sessionToken: token)
        Task { await refreshWorkspaceMembers() }
        Task { await adoptAccountLanguage() }
    }

    func activateGitHubSession(connection: GitHubConnection, restoringWorkspace: String? = nil) async {
        sessionGeneration = UUID()
        let generation = sessionGeneration
        if restoringWorkspace == nil { finishRestore() }
        webSocketService.disconnect()
        let sessionToken = SessionStore.sessionToken
        guard await requestAIConsent(sessionToken: sessionToken), generation == sessionGeneration else {
            if generation == sessionGeneration { signOut() }
            return
        }
        if let sessionToken, !sessionToken.isEmpty {
            SessionStore.aiConsentSession = SessionStore.consentMark(forSessionToken: sessionToken)
        }
        isGuest = false
        membersLoading = false
        workspaceMembers = []
        workspaceName = nil; canRenameWorkspace = false
        membersError = nil
        var user = AppState.user(from: connection)
        let orgId = restoringWorkspace ?? connection.repository
        user.teamID = orgId
        if currentUser?.teamID != user.teamID {
            organization = OrganizationGraph(nodes: [], edges: [])
        }
        let accountID = SessionStore.githubUserId
        SessionStore.currentUserID = user.id
        SessionStore.orgId = orgId
        ShareSession.publish(token: sessionToken, org: orgId, base: backendBaseURL)
        SessionStore.accountID = accountID
        await openWorkspace(user: user, token: sessionToken, accountID: accountID, restoring: restoringWorkspace != nil)
        guard generation == sessionGeneration else { return }
        // The device token is bound to a person on the server. Re-binding it on
        // sign-in is what stops a phone that changed hands from receiving the
        // previous account's decisions.
        PushService.shared.registerExistingToken(sessionToken: SessionStore.sessionToken)
        // Load the org in the background so entry never blocks on reachability.
        if orgId == connection.repository {
            Task { await loadOrganization(owner: orgOwner(orgId), repo: orgRepo(orgId)) }
        }
        Task { await refreshWorkspaceMembers() }
        // And the account's language: chosen here, on the web or on another
        // phone, it is one choice. Pushing this phone's language on every
        // start used to overwrite a choice made anywhere else, and the web
        // stayed in English beside cards written in Japanese.
        Task { await adoptAccountLanguage() }
    }

    private func openWorkspace(user: User, token: String?, accountID: String?, restoring: Bool) async {
        let generation = sessionGeneration
        let orgID = user.teamID ?? ""
        if orgID.isEmpty {
            cardService.reset()
            membersError = String(localized: "This account has no workspace. Join a team to send requests.")
        }
        cardService.setActiveUser(user.id)
        if !orgID.isEmpty {
            cardService.adoptOrganization(orgID, cacheScope: cacheScope(for: user, accountID: accountID, token: token))
        }
        currentUser = user
        isAuthenticated = true
        if restoring {
            isBootstrapping = false
            restoreStatus = orgID.isEmpty ? nil : .joiningWorkspace
        }

        // Billing and the relay both need the confirmed identity. They can
        // start together, and a slow purchase service need not hold the feed.
        let billing = Task {
            guard generation == sessionGeneration, let accountID else { return }
            await SubscriptionService.shared.identify(accountID)
        }
        if !orgID.isEmpty {
            try? await webSocketService.connect(urlString: relayURL, userId: user.id, orgId: orgID, sessionToken: token)
        }
        if !restoring { await billing.value }
    }

    private func finishRestore() {
        restoreRetry?.cancel()
        restoreRetry = nil
        restoreStatus = nil
        needsWorkspaceSelection = false
        isBootstrapping = false
    }

    private func orgOwner(_ full: String) -> String { full.split(separator: "/").first.map(String.init) ?? "" }
    private func orgRepo(_ full: String) -> String { full.split(separator: "/").dropFirst().first.map(String.init) ?? "" }

    func loadOrganization(owner: String, repo: String) async {
        let generation = sessionGeneration
        guard !owner.isEmpty, !repo.isEmpty,
              let base = backendBaseURL,
              let token = SessionStore.sessionToken,
              let url = URL(string: "orgs/\(owner)/\(repo)/graph", relativeTo: base) else { return }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-session-token")
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else { return }
            guard generation == sessionGeneration, isAuthenticated, !isGuest,
                  currentUser?.teamID == "\(owner)/\(repo)",
                  SessionStore.sessionToken == token else { return }
            organization = try JSONDecoder().decode(OrganizationGraph.self, from: data)
        } catch {
        }
    }

    func signOut() {
        sessionGeneration = UUID()
        finishRestore()
        resolveAIConsent(false)
        let generation = sessionGeneration
        let sessionToken = SessionStore.sessionToken
        Task {
            // Drop back to an anonymous RevenueCat id so the next account on this
            // device does not inherit this person's entitlement.
            if sessionGeneration == generation { await SubscriptionService.shared.signOut() }
            // Unregister while the token is still valid — afterwards the server
            // has no way to know which device to forget, and this phone keeps
            // buzzing about someone else's decisions.
            await PushService.shared.unregister(sessionToken: sessionToken)
        }
        PushService.shared.setBadge(0)
        AppReads.shared.reset()
        // Two things that used to survive a sign-out and reach the next
        // account on this phone: the outbox, whose queued decisions the relay
        // would have stamped with the new session's sender, and "how I work",
        // which went out as senderContext on every route the next person made.
        webSocketService.clearOutbox()
        webSocketService.disconnect()
        webSocketService.clearPendingEvents()
        githubService.disconnect()
        cardService.reset()
        SessionStore.clear()
        userContext = ""
        UserDefaults.standard.removeObject(forKey: "userContext")
        UserDefaults.standard.removeObject(forKey: FirstRunFlags.promptedGitHubConnect)
        // Unsent drafts — a message half typed, a daily report — are this
        // account's words, not the next person's on this phone.
        let defaults = UserDefaults.standard
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix("chat.draft.") || key.hasPrefix("daily-draft:") {
            defaults.removeObject(forKey: key)
        }
        // The translations it was given, kept on the phone (#225).
        ChatTranslations.shared.forgetAll()
        isGuest = false
        isAuthenticated = false
        currentUser = nil
        organization = OrganizationGraph(nodes: [], edges: [])
        workspaceMembers = []
        membersError = nil
        membersLoading = false
        userContext = ""
    }

    enum AccountError: LocalizedError {
        case notSignedIn
        case server(String)

        var errorDescription: String? {
            switch self {
            case .notSignedIn: String(localized: "Sign in before deleting your account.")
            case .server(let message): message
            }
        }
    }

    /// Erase the account on the server, then leave. Signing out locally first
    /// would throw away the session token the request needs, and signing out
    /// only locally would leave the account alive on a server the user believes
    /// they have left.
    func deleteAccount() async throws {
        let generation = sessionGeneration
        guard let base = backendBaseURL, let token = accountToken() else {
            throw AccountError.notSignedIn
        }
        var request = URLRequest(url: base.appending(path: "account"))
        request.httpMethod = "DELETE"
        request.timeoutInterval = 20
        request.setValue(token, forHTTPHeaderField: "x-session-token")

        let (data, response) = try await accountSession.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw AccountError.server(String(localized: "No response from the server."))
        }
        guard (200...299).contains(http.statusCode) else {
            let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["message"] as? String
            throw AccountError.server(message ?? String(localized: "Could not delete your account."))
        }
        // The deletion belongs to the identity that sent it. A later login or
        // demo session must not be signed out by the old request completing.
        guard generation == sessionGeneration, accountToken() == token else { return }
        signOut()
    }

    /// Switching repositories switches organizations, so the cards on screen
    /// belong to the old one and have to go. They are dropped locally only —
    /// they are still the other org's decisions, and deleting them there would
    /// take the rest of that team's pending work with them.
    ///
    /// The socket has to move too. It used to stay joined to the previous org,
    /// so after a switch the feed showed the new repository's name while
    /// receiving the old repository's decisions.
    func handleRepositoryChanged() async {
        cardService.reset()
        guard let connection = githubService.connection else { return }
        await activateGitHubSession(connection: connection)
    }
}
