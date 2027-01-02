import Combine
import Foundation
import SwiftUI

/// One conversation in the list: a channel, a teammate, a group, or one of
/// the team's agents.
struct ChatConversation: Identifiable, Hashable {
    enum Kind: Hashable { case channel, person, group, agent }
    let kind: Kind
    /// `b:<slug>`, `dm:<ref>`, `g:<id>` or `ag:<agentId>` — what the Worker calls it for this person.
    let view: String
    let name: String
    var member: ChatMember?
    /// A channel only its members see.
    var isPrivate: Bool = false
    /// A group's people besides you.
    var refs: [String] = []
    /// Set for a conversation with one of the team's agents.
    var agent: ChatAgent? = nil
    var id: String { view }

    /// What the Worker calls your conversation with this agent.
    static func agentView(_ agentId: String) -> String { "ag:\(agentId)" }

    /// Your own conversation with an agent: only you see it, and whatever
    /// you write there the agent answers.
    static func forAgent(_ a: ChatAgent) -> ChatConversation {
        ChatConversation(kind: .agent, view: agentView(a.id), name: a.name, member: nil, agent: a)
    }

    /// Conversations in the order a person set; the rest keep theirs.
    static func inOrder(_ list: [ChatConversation], _ order: [String]) -> [ChatConversation] {
        let rank = Dictionary(order.enumerated().map { ($1, $0) }, uniquingKeysWith: { a, _ in a })
        return list.enumerated()
            .sorted { (rank[$0.element.view] ?? Int.max, $0.offset) < (rank[$1.element.view] ?? Int.max, $1.offset) }
            .map(\.element)
    }

    /// The agents you have talked with, the newest talk first.
    static func agentConversations(agents: [ChatAgent], activity: [String: ChatActivity]) -> [ChatConversation] {
        agents.filter { activity[agentView($0.id)] != nil }
            .map { forAgent($0) }
            .sorted { (activity[$0.view]?.lastAt ?? "") > (activity[$1.view]?.lastAt ?? "") }
    }
}

/// One of the team's agents writing its answer, and the thread it goes in.
struct ChatAgentTyping: Hashable {
    let agent: ChatAgentFace
    let parentId: String?
}

/// Messages that have not reached the server, kept on this phone until they
/// do or are thrown away (#342), each under the account, workspace and
/// conversation it was written in (#331).
struct ChatOutbox {
    struct Entry: Codable, Equatable {
        let clientId: String
        let user: String
        let orgId: String
        let view: String
        let text: String
        let decide: Bool
        let parentId: String?
        let alsoChannel: Bool
        let files: [ChatFile]
        var replyTo: ChatQuote?
        /// When it was first sent.
        let createdAt: String
        /// Why it did not go, when that is known.
        var reason: String?
    }

    /// "chat.draft." so signing out takes it away with the drafts.
    static let key = "chat.draft.outbox"

    static func load(from defaults: UserDefaults = .standard) -> [String: Entry] {
        guard let data = defaults.data(forKey: key), let list = try? JSONDecoder().decode([Entry].self, from: data) else { return [:] }
        return Dictionary(list.map { ($0.clientId, $0) }, uniquingKeysWith: { a, _ in a })
    }

    static func save(_ entries: [String: Entry], to defaults: UserDefaults = .standard) {
        guard !entries.isEmpty else { defaults.removeObject(forKey: key); return }
        if let data = try? JSONEncoder().encode(entries.values.sorted { $0.createdAt < $1.createdAt }) { defaults.set(data, forKey: key) }
    }

    /// The ones held for one conversation, of this account in this
    /// workspace: its own messages, or one thread's replies. Oldest first.
    static func held(_ entries: [String: Entry], user: String, orgId: String, view: String, thread parentId: String?) -> [Entry] {
        entries.values.filter { e in
            e.user == user && e.orgId == orgId && e.view == view
                && (parentId == nil ? (e.parentId == nil || e.alsoChannel) : e.parentId == parentId)
        }
        .sorted { $0.createdAt < $1.createdAt }
    }
}

/// A short window for tab visits. The store owns the reads so leaving a
/// tab cannot cancel a request another tab or the badge still needs.
@MainActor
final class ChatListRefresh {
    enum List: String { case overview, channels, emoji, userGroups, sidebar, threads, inbox, later, scheduled }
    enum Policy { case ifStale, now, changed }

    private let now: () -> ContinuousClock.Instant
    private var readAt: [List: ContinuousClock.Instant] = [:]
    private var pending: [List: Task<Void, Never>] = [:]
    private var invalidated: Set<List> = []
    private(set) var requested: Set<List> = []

    init(now: @escaping () -> ContinuousClock.Instant = { .now }) {
        self.now = now
    }

    func request(_ list: List, policy: Policy, read: @escaping @MainActor () async -> Bool) -> Task<Void, Never>? {
        if policy == .changed { invalidate(list) }
        if let task = pending[list] { return task }
        if policy == .ifStale, let at = readAt[list], at.duration(to: now()) < .seconds(15) { return nil }

        requested.insert(list)
        let task = Task {
            defer { pending[list] = nil }
            repeat {
                invalidated.remove(list)
                let succeeded = await read()
                guard !Task.isCancelled else { return }
                readAt[list] = succeeded ? now() : nil
                // A live change can arrive after the server took this snapshot.
                // One more read covers all changes since the request began.
            } while invalidated.contains(list)
        }
        pending[list] = task
        return task
    }

    func invalidate(_ list: List) {
        readAt[list] = nil
        invalidateInFlight(list)
    }

    func invalidateInFlight(_ list: List) {
        if pending[list] != nil { invalidated.insert(list) }
    }

    /// Local changes to a list must survive a response that predates them.
    func canApply(_ list: List) -> Bool { !invalidated.contains(list) }

    func cancel() {
        for task in pending.values { task.cancel() }
    }
}

/// Everything the chat tab knows, kept current by the relay's channel events.
@MainActor
final class ChatStore: ObservableObject {
    @Published private(set) var members: [ChatMember] = []
    /// What a message needs from the workspace to be drawn: its emoji, the
    /// API's address, and everyone's photos.
    var assets: ChatAssets {
        let me = members.first { $0.mine }
        var avatars: [String: String] = [:]
        for m in members { if let a = m.avatarUrl, !a.isEmpty { avatars[m.ref] = a } }
        return ChatAssets(emoji: emoji, base: baseURL, avatars: avatars, myAvatar: me?.avatarUrl, myName: me?.name)
    }
    /// A member's photo, by ref.
    func avatar(of ref: String?) -> String? {
        guard let ref else { return nil }
        return members.first { $0.ref == ref }?.avatarUrl
    }
    @Published private(set) var businesses: [ChatBusiness] = []
    @Published private(set) var groups: [ChatGroup] = []
    /// This workspace's own emoji, by name. Only this workspace's.
    @Published private(set) var emoji: [ChatEmoji] = []
    /// Threads you are in, the newest reply first.
    @Published private(set) var threads: [ChatThreadItem] = []
    /// "@sales": the workspace's user groups, for the composer.
    @Published private(set) var userGroups: [ChatUserGroup] = []
    /// Your starred conversations and your own sections.
    @Published private(set) var sidebar = ChatSidebar()
    @Published private(set) var activity: [String: ChatActivity] = [:]
    @Published private(set) var reads: [String: String] = [:]
    @Published var prefs: [String: String] = [:]
    @Published private(set) var mine: ChatMine?
    @Published private(set) var messages: [String: [ChatMessage]] = [:]
    @Published private(set) var more: [String: Bool] = [:]
    /// Conversations whose older messages are being read, and ones whose
    /// last page of them could not be.
    @Published private(set) var olderLoading: Set<String> = []
    @Published private(set) var olderFailed: Set<String> = []
    @Published private(set) var inbox: [ChatActivityItem] = []
    @Published private(set) var saved: [ChatSaved] = []
    @Published private(set) var scheduled: [ChatScheduled] = []
    @Published var thinking: [String: String] = [:]
    /// "@hayao": the agents you can call here, the team's and your own.
    @Published private(set) var agents: [ChatAgent] = []
    /// Agents writing answers, by conversation, until each one has.
    @Published var agentTyping: [String: [ChatAgentTyping]] = [:]
    /// What has been asked for at least once in this workspace — the list
    /// ("overview"), Activity ("inbox"), Threads ("threads") — answered or
    /// not. Until then an empty list is one still on its way, and drawn as
    /// one, not as "nothing here yet".
    @Published var loaded: Set<String> = []
    @Published var thread: ChatThread? {
        // The thread as it stands — replies sent, edited, arrived live —
        // kept for the next time it is opened (#209).
        didSet {
            if var t = thread, let key = viewKey(t.parent.id) {
                t.replies.removeAll { $0.id.hasPrefix("tmp-") }
                threadCache[key] = t
            }
        }
    }
    @Published var error: String?
    /// A tapped notification's message, in this workspace, waiting for
    /// Activity to open its conversation (and the conversation its thread).
    @Published var pendingOpen: PushService.MessageTarget?
    /// The reply a thread is being opened at, for the thread to scroll to
    /// once it has been read.
    @Published var threadJump: String?
    /// What was last shown, in memory, for this account and workspace: a
    /// thread's replies and a teammate's profile, drawn at once when opened
    /// again and replaced by what the server says behind them.
    private var threadCache: [String: ChatThread] = [:]
    /// The continuous history proven by server pages, independent of visible
    /// live/outbox additions. An empty established range differs from no read.
    private struct ThreadRange {
        let orderedIds: [String]
        var ids: Set<String> { Set(orderedIds) }
        let more: Bool?
        let nextCursor: String?
    }
    private var threadRanges: [String: ThreadRange] = [:]
    /// The open thread's replies still being read, or not read: said in the
    /// sheet rather than shown as a thread with nothing in it.
    @Published private(set) var threadLoading = false
    @Published private(set) var threadFailed = false
    @Published private(set) var threadOlderLoading = false
    @Published private(set) var threadOlderFailed = false
    @Published private(set) var threadReferenceId: String?
    @Published private(set) var threadReferenceLoading = false
    @Published private(set) var threadReferenceFailed = false
    @Published var threadReference: ChatMessage?
    private var referenceNavigation = UUID()
    /// How far each thread was last read here, so a reply arriving while it
    /// is open is read once.
    private var threadReadTo: [String: String] = [:]
    private var profiles: [String: (profile: ChatProfile, at: Date)] = [:]
    private func viewKey(_ id: String) -> String? {
        guard let orgId, let me = appState?.currentUser?.id else { return nil }
        return "\(me)|\(orgId)|\(id)"
    }

    private weak var appState: AppState?
    private var bag = Set<AnyCancellable>()
    private let page = 150
    private var listRefresh = ChatListRefresh()
    private var connectionWatch: AnyCancellable?

    init() {
        NotificationCenter.default.publisher(for: .chatMessageEvent)
            .receive(on: RunLoop.main)
            .sink { [weak self] note in self?.receiveMessage(note.object as? Data) }
            .store(in: &bag)
        NotificationCenter.default.publisher(for: .chatInboxChanged)
            .receive(on: RunLoop.main)
            .sink { [weak self] note in
                guard let self, let org = note.userInfo?["orgId"] as? String, org == self.orgId else { return }
                self.scheduleInboxRefresh(threads: true)
            }
            .store(in: &bag)
        NotificationCenter.default.publisher(for: .chatProgressEvent)
            .receive(on: RunLoop.main)
            .sink { [weak self] note in self?.receiveProgress(note.object as? Data) }
            .store(in: &bag)
        // Somebody joined or left: "@" and the people list know them now.
        NotificationCenter.default.publisher(for: .chatMembersChanged)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                guard let self else { return }
                self.refreshAfterChange([.overview, .channels, .userGroups])
                Task { await self.appState?.refreshWorkspaceMembers() }
            }
            .store(in: &bag)
        NotificationCenter.default.publisher(for: .chatActivityChanged)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.refreshAfterChange([.inbox]) }
            .store(in: &bag)
        NotificationCenter.default.publisher(for: .chatReadsChanged)
            .receive(on: RunLoop.main)
            .sink { [weak self] note in self?.readElsewhere(note.userInfo ?? [:]) }
            .store(in: &bag)
    }

    /// Read on another device (or marked unread there): the same here, and
    /// the notifications this phone still shows for it come down.
    func readElsewhere(_ value: [AnyHashable: Any]) {
        if let items = value["items"] as? [String] {
            listRefresh.invalidateInFlight(.inbox)
            listRefresh.invalidateInFlight(.threads)
            let keys = Set(items)
            inbox = inbox.map { var i = $0; if i.unread && keys.contains(i.id) { i.unread = false }; return i }
            let read = (value["threads"] as? [[String: Any]] ?? []).compactMap { t -> ChatService.ThreadRead? in
                guard let id = t["thread"] as? String, let at = t["lastReadAt"] as? String else { return nil }
                return ChatService.ThreadRead(thread: id, lastReadAt: at)
            }
            threadsRead(read)
            PushService.clearDelivered(messageIds: Self.messageIds(items))
            return
        }
        guard let view = value["view"] as? String, let at = value["lastReadAt"] as? String else { return }
        // An app looked at elsewhere (Automations on the web): its cards stop
        // counting on this phone's icon too.
        if view.hasPrefix("app:") { AppReads.shared.merge([view: at]); return }
        let unread = value["unread"] as? Bool == true
        if let parentId = value["thread"] as? String {
            if unread { refreshAfterChange([.threads, .inbox]); return }
            listRefresh.invalidateInFlight(.threads)
            listRefresh.invalidateInFlight(.inbox)
            if let i = threads.firstIndex(where: { $0.parent.id == parentId }) { threads[i].unread = false }
            inbox = inbox.map { var i = $0; if i.unread && ((i.message.parentId == parentId && i.message.createdAt <= at) || (i.message.id == parentId && i.type != "reaction")) { i.unread = false }; return i }
            PushService.clearDelivered(channel: view, parentId: parentId, orgId: orgId)
            return
        }
        listRefresh.invalidateInFlight(.overview)
        if unread { reads[view] = at; return }
        listRefresh.invalidateInFlight(.inbox)
        if at > (reads[view] ?? "") { reads[view] = at }
        inbox = inbox.map { var i = $0; if i.unread && i.message.channel == view && i.message.parentId == nil && i.message.createdAt <= at { i.unread = false }; return i }
        PushService.clearDelivered(channel: view, parentId: nil, orgId: orgId)
    }

    func bind(_ appState: AppState) {
        guard self.appState !== appState else { return }
        self.appState = appState
        ChatMediaURLs.shared.onSessionRejected = { [weak appState] in appState?.signOut() }
        ChatSends.shared.retry = { [weak self] id in Task { await self?.sendAgain(id) } }
        ChatSends.shared.discard = { [weak self] id in self?.throwAway(id) }
        // Told before the account or workspace changes, with the new one:
        // nothing of the last is left on screen under it.
        scopeWatch = appState.$currentUser
            .map { "\($0?.id ?? "")|\($0?.teamID ?? "")" }
            .removeDuplicates()
            .sink { [weak self] next in self?.adopt(next) }
        connectionWatch = appState.$connectionState
            .removeDuplicates()
            .filter { $0 == .connected }
            .sink { [weak self] _ in
                guard let self else { return }
                // Reads started before joining can miss changes, including
                // on the first connection after a workspace switch.
                self.refreshAfterChange(self.listRefresh.requested)
            }
    }

    /// Whose chat this is, and in which workspace: "user|org".
    private var scope = ""
    private var scopeGeneration = UUID()
    private var scopeWatch: AnyCancellable?

    /// Another account or workspace: everything held for the last one goes,
    /// so a channel that shares a name never shows the other's messages,
    /// even while its own load (#331). Answers to what the last one asked
    /// are dropped as they arrive. Messages not yet sent stay kept, each
    /// for the workspace it was written in.
    private func adopt(_ next: String) {
        guard next != scope else { return }
        scope = next
        scopeGeneration = UUID()
        listRefresh.cancel()
        listRefresh = ChatListRefresh()
        ChatMediaURLs.shared.reset(sessionRejected: next.hasPrefix("|"))
        loadDrafts()
        threadNavigation = UUID()
        threadTarget = nil
        referenceNavigation = UUID()
        threadOlderLoading = false; threadOlderFailed = false
        threadReference = nil; threadReferenceId = nil; threadReferenceLoading = false; threadReferenceFailed = false
        quoteUpdates = [:]
        messageChanges = [:]
        messageRevision = 0
        threadReads.values.forEach { $0.cancel() }
        threadReads = [:]
        inboxRefresh?.cancel()
        inboxRefresh = nil
        inboxRefreshNeeded = false
        threadsRefreshNeeded = false
        reactionChanges = [:]
        members = []; businesses = []; groups = []; emoji = []; threads = []; userGroups = []
        sidebar = ChatSidebar(); activity = [:]; reads = [:]; prefs = [:]; mine = nil; agents = []
        updateMentionDirectory()
        messages = [:]; more = [:]; olderLoading = []; olderFailed = []
        inbox = []; saved = []; scheduled = []; cancelling = []
        thinking = [:]; agentTyping = [:]; loaded = []
        thread = nil; threadLoading = false; threadFailed = false; threadReadTo = [:]
        pendingOpen = nil; threadJump = nil; dataWarning = nil; dataBlocked = nil; error = nil
        if next.hasPrefix("|") {
            // Signed out: signing out has taken them off the phone.
            outboxLoaded = false
            heldSends = [:]
        } else if !outboxLoaded {
            heldSends = ChatOutbox.load()
            outboxLoaded = true
        }
    }

    private var orgId: String? { appState?.currentUser?.teamID }
    private var base: URL? { appState?.backendBaseURL }
    var myRef: String? { members.first { $0.mine }?.ref }

    // MARK: The list

    /// In the order the person dragged them into (on the web); the rest
    /// follow in the team's order.
    var channels: [ChatConversation] {
        ChatConversation.inOrder(businesses.map(channelConversation), sidebar.order ?? [])
    }

    private func channelConversation(_ business: ChatBusiness) -> ChatConversation {
        ChatConversation(kind: .channel, view: "b:\(business.slug)", name: business.name, member: nil, isPrivate: business.isPrivate == true)
    }

    /// Group DMs, named by their people, newest talk first.
    var groupConversations: [ChatConversation] {
        groups.map(groupConversation)
            .sorted { (activity[$0.view]?.lastAt ?? "") > (activity[$1.view]?.lastAt ?? "") }
    }

    private func groupConversation(_ group: ChatGroup) -> ChatConversation {
        let names = group.refs.map { ref in members.first { $0.ref == ref }?.name ?? String(localized: "a teammate") }
        return ChatConversation(kind: .group, view: group.view, name: ListFormatter.localizedString(byJoining: names), member: nil, refs: group.refs)
    }

    func emojiURL(_ name: String) -> URL? {
        let bare = name.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
        guard let e = emoji.first(where: { $0.name == bare }) else { return nil }
        return URL(string: e.url)
    }
    var baseURL: URL? { base }

    /// A link to one message, the same the web copies: it opens where the
    /// message is, for whoever can read it, in the workspace it was said in.
    func messageLink(_ m: ChatMessage) async -> URL? {
        guard let base, let web = await ChatJamLink.webURL(base: base) else { return nil }
        return Self.messageLink(web: web, messageId: m.id, orgId: orgId)
    }
    nonisolated static func messageLink(web: URL, messageId: String, orgId: String?) -> URL? {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_."))
        guard let id = messageId.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        let org = orgId.flatMap { $0.addingPercentEncoding(withAllowedCharacters: allowed) }.map { "/\($0)" } ?? ""
        return URL(string: "\(web.absoluteString)/#/m/\(id)\(org)")
    }
    var people: [ChatConversation] {
        members.filter { !$0.mine }.map(personConversation)
            .sorted { (activity[$0.view]?.lastAt ?? "") > (activity[$1.view]?.lastAt ?? "") }
    }

    private func personConversation(_ member: ChatMember) -> ChatConversation {
        ChatConversation(kind: .person, view: "dm:\(member.ref)", name: member.name, member: member)
    }

    /// Conversations with agents that have something in them, newest first.
    var agentConversations: [ChatConversation] {
        ChatConversation.agentConversations(agents: agents, activity: activity)
    }
    func conversation(for view: String) -> ChatConversation? {
        if view.hasPrefix("ag:") {
            let id = String(view.dropFirst(3))
            return agents.first { $0.id == id }.map { ChatConversation.forAgent($0) }
        }
        // The prefix is ASCII. Split before the ID even if it starts with a combining mark.
        if view.utf8.starts(with: "b:".utf8) {
            let slug = String(decoding: view.utf8.dropFirst(2), as: UTF8.self)
            if let business = businesses.first(where: { $0.slug == slug }) {
                return channelConversation(business)
            }
        } else if view.utf8.starts(with: "dm:".utf8) {
            let ref = String(decoding: view.utf8.dropFirst(3), as: UTF8.self)
            if let member = members.first(where: { !$0.mine && $0.ref == ref }) {
                return personConversation(member)
            }
        }
        return groups.first { $0.view == view }.map(groupConversation)
    }

    /// Said since you last read, and not muted.
    func isFresh(_ view: String) -> Bool {
        guard prefs[view] == nil || prefs[view] == "all", let a = activity[view], a.lastBy != "me" else { return false }
        return a.lastAt > (reads[view] ?? "")
    }
    var unreadInbox: Int { inbox.filter(\.unread).count }
    /// Direct and group conversations with something new, for the DMs tab.
    var unreadDMs: Int {
        var count = 0
        for member in members where !member.mine && isFresh("dm:\(member.ref)") { count += 1 }
        for group in groups where isFresh(group.view) { count += 1 }
        return count
    }
    func mentions(in view: String) -> Int { inbox.filter { $0.unread && $0.type == "mention" && $0.message.channel == view }.count }
    func nameOf(ref: String) -> String {
        if ref == myRef { return String(localized: "You") }
        return members.first { $0.ref == ref }?.name ?? String(localized: "a teammate")
    }

    func loadLists(_ lists: Set<ChatListRefresh.List>, policy: ChatListRefresh.Policy = .ifStale) async {
        guard !Task.isCancelled, let orgId, let base else { return }
        let generation = scopeGeneration
        let tasks = lists.compactMap { list in
            listRefresh.request(list, policy: policy) { [weak self] in
                guard let self, generation == self.scopeGeneration else { return false }
                return await self.readList(list, orgId: orgId, base: base, generation: generation)
            }
        }
        for task in tasks { await task.value }
    }

    private func refreshAfterChange(_ lists: Set<ChatListRefresh.List>) {
        guard !lists.isEmpty else { return }
        for list in lists { listRefresh.invalidate(list) }
        let generation = scopeGeneration
        Task {
            guard generation == scopeGeneration else { return }
            await loadLists(lists)
        }
    }

    private func readList(_ list: ChatListRefresh.List, orgId: String, base: URL, generation: UUID) async -> Bool {
        func canApply() -> Bool { generation == scopeGeneration && !Task.isCancelled }
        func read<Value>(_ fetch: () async throws -> Value, apply: (Value) -> Void) async throws {
            let value = try await fetch()
            if canApply() { apply(value) }
        }

        do {
            switch list {
            case .overview:
                let revision = messageRevision
                try await read({ try await ChatService.overview(orgId: orgId, base: base) }) { overview in
                    members = overview.members
                    var latest = Dictionary(uniqueKeysWithValues: overview.activity.map { ($0.channel, $0) })
                    for change in messageChanges.values where change.revision > revision {
                        let channel = change.message.channel
                        if let live = activity[channel], live.lastAt > (latest[channel]?.lastAt ?? "") {
                            latest[channel] = live
                        }
                    }
                    activity = latest
                    reads = overview.reads ?? [:]
                    AppReads.shared.merge(reads)
                    prefs = overview.prefs ?? [:]
                    mine = overview.mine
                    groups = overview.groups ?? []
                    agents = overview.agents ?? []
                    updateMentionDirectory()
                }
            case .channels:
                try await read({ try await ChatService.businesses(orgId: orgId, base: base) }) { businesses = $0 }
            case .emoji:
                try await read({ try await ChatService.emoji(orgId: orgId, base: base) }) { emoji = $0 }
            case .userGroups:
                try await read({ try await ChatService.userGroups(orgId: orgId, base: base) }) {
                    userGroups = $0
                    updateMentionDirectory()
                }
            case .sidebar:
                try await read({ try await ChatService.sidebar(orgId: orgId, base: base) }) { sidebar = $0 }
            case .threads:
                try await read({ try await ChatService.threads(orgId: orgId, base: base) }) { threads = $0 }
            case .inbox:
                try await read({ try await ChatService.activity(orgId: orgId, base: base) }) { inbox = $0 }
            case .later:
                try await read({ try await ChatService.later(orgId: orgId, base: base) }) {
                    if listRefresh.canApply(.later) { saved = $0 }
                }
            case .scheduled:
                try await read({ try await ChatService.scheduled(orgId: orgId, base: base) }) {
                    if listRefresh.canApply(.scheduled) { scheduled = $0 }
                }
            }
            if canApply() { loaded.insert(list.rawValue) }
            return true
        } catch {
            guard canApply() else { return false }
            loaded.insert(list.rawValue)
            if list == .overview || list == .channels { self.error = error.localizedDescription }
            return false
        }
    }

    private func updateMentionDirectory() {
        ChatMentionDirectory.shared.update(members: members, groups: userGroups, agents: agents)
    }

    /// The agents as `/channels/agents` last returned them, after a change
    /// made on the Agents screen: the composer offers them at once.
    func setAgents(_ list: [ChatAgent]) {
        // `/channels/agents` lists only your own; the ones others added to
        // your channels stay until the next overview says otherwise.
        let ids = Set(list.map(\.id))
        agents = list + agents.filter { $0.placed == true && !ids.contains($0.id) }
        listRefresh.invalidateInFlight(.overview)
        updateMentionDirectory()
    }

    /// "@" suggestions for agents in one conversation: handle, then what the
    /// chip says. One somebody added to a channel is offered only there.
    func agentMentions(in view: String) -> [(handle: String, label: String, emoji: String, avatarUrl: String?)] {
        agents.filter { $0.placed != true || ($0.channels ?? []).contains(view) }
            .map { (handle: $0.handle, label: $0.name, emoji: $0.glyph, avatarUrl: $0.avatarUrl) }
    }

    /// The agents in a channel or a group, and the ones you could add.
    func channelAgents(_ view: String) async -> ChatService.ChannelAgents? {
        guard let orgId, let base else { return nil }
        return try? await ChatService.channelAgents(orgId: orgId, channel: view, base: base)
    }

    /// Bring an agent in, or take it out. Nil when it worked, else why not.
    func placeAgent(_ agentId: String, in view: String, add: Bool) async -> String? {
        guard let orgId, let base else { return String(localized: "That did not save.") }
        do {
            try await ChatService.placeAgent(orgId: orgId, channel: view, agentId: agentId, add: add, base: base)
            await loadLists([.overview], policy: .changed)
            return nil
        } catch {
            return (error as? LocalizedError)?.errorDescription ?? String(localized: "That did not save.")
        }
    }

    func loadThreads(policy: ChatListRefresh.Policy = .now) async {
        let generation = scopeGeneration
        await loadLists([.threads], policy: policy)
        guard !Task.isCancelled, generation == scopeGeneration else { return }
        Task {
            guard generation == scopeGeneration else { return }
            await readAhead()
        }
    }

    /// A thread, read once more a moment later when the first read fails —
    /// a phone's connection drops for a second often enough.
    private struct ThreadRead {
        var thread: ChatThread
        /// IDs from the server page, excluding live overlays outside its range.
        let fetchedOrder: [String]
        var fetchedIds: Set<String> { Set(fetchedOrder) }
    }
    private var threadReads: [String: Task<ThreadRead?, Never>] = [:]
    private var threadNavigation = UUID()
    var threadPresentation: UUID { threadNavigation }
    private var threadTarget: (channel: String, parentId: String)?
    /// Prefetch and navigation share a read, including its explicit retry.
    private func readThread(channel: String, parentId: String, before: String? = nil) async -> ThreadRead? {
        guard let orgId, let base else { return nil }
        let generation = scopeGeneration
        let key = "\(generation)|\(base)|\(channel)|\(parentId)|\(before ?? "")"
        if let pending = threadReads[key] { return await pending.value }
        let revision = messageRevision
        let pending = Task { () -> ThreadRead? in
            for attempt in 0...1 {
                do {
                    let t = try await ChatService.thread(orgId: orgId, channel: channel, messageId: parentId, before: before, base: base)
                    return self.threadRead(t, after: revision)
                } catch ChatService.Failure.server(404, _) {
                    // The last reply may have disappeared while offline.
                    // A failed connection alone must leave the cache intact.
                    guard generation == self.scopeGeneration, !Task.isCancelled else { return nil }
                    let gone = ChatMessage(id: parentId, channel: channel, kind: "message", body: "",
                                           mine: false, createdAt: "", deleted: true, replyCount: 0)
                    self.upsert(gone)
                    return nil
                } catch {
                    guard attempt == 0 else { return nil }
                    do { try await Task.sleep(for: .seconds(1)) } catch { return nil }
                    guard generation == self.scopeGeneration, !Task.isCancelled else { return nil }
                }
            }
            return nil
        }
        threadReads[key] = pending
        let result = await pending.value
        threadReads[key] = nil
        guard generation == scopeGeneration else { return nil }
        return result
    }

    /// Only successful page installation may change continuity proof.
    private func recordThreadRange(_ page: ChatThread, serverOrder: [String]) {
        guard let key = viewKey(page.parent.id) else { return }
        var seen: Set<String> = []
        let ordered = serverOrder.filter { seen.insert($0).inserted }
        threadRanges[key] = ThreadRange(orderedIds: ordered, more: page.more, nextCursor: page.nextCursor)
    }

    private func threadRead(_ page: ChatThread, after revision: Int) -> ThreadRead? {
        guard let merged = mergingChanges(into: page, after: revision) else { return nil }
        return ThreadRead(thread: merged, fetchedOrder: page.replies.map(\.id))
    }

    private var messageRevision = 0
    private var messageChanges: [String: (revision: Int, message: ChatMessage)] = [:]
    /// Preserve the server's tie order across page boundaries; IDs are not row order.
    private func orderedReplies(_ replies: [ChatMessage]) -> [ChatMessage] {
        replies.enumerated().sorted { left, right in
            if left.element.createdAt == right.element.createdAt { return left.offset < right.offset }
            return left.element.createdAt < right.element.createdAt
        }.map(\.element)
    }

    private func mergingChanges(into read: ChatThread, after revision: Int) -> ChatThread? {
        var result = read
        for change in messageChanges.values.filter({ $0.revision > revision }).sorted(by: { $0.revision < $1.revision }) {
            let m = change.message
            guard m.channel == result.parent.channel else { continue }
            result.parent = result.parent.refreshingQuotes(from: m)
            result.replies = result.replies.map { $0.refreshingQuotes(from: m) }
            if m.id == result.parent.id {
                guard !m.removedFromHistory else { return nil }
                result.parent = m
            } else if m.parentId == result.parent.id {
                if m.isDeleted { result.replies.removeAll { $0.id == m.id } }
                else if let i = result.replies.firstIndex(where: { $0.id == m.id }) { result.replies[i] = m }
                else { result.replies.append(m) }
            }
        }
        result.replies = orderedReplies(result.replies)
        return result
    }

    private func readAhead() async {
        let generation = scopeGeneration
        for item in threads.filter(\.unread).prefix(3) {
            guard generation == scopeGeneration else { return }
            guard let key = viewKey(item.parent.id), threadCache[key] == nil, thread?.parent.id != item.parent.id,
                  let t = await readThread(channel: item.parent.channel, parentId: item.parent.id),
                  generation == scopeGeneration else { continue }
            if threadCache[key] == nil {
                recordThreadRange(t.thread, serverOrder: t.fetchedOrder)
                threadCache[key] = t.thread
            }
        }
    }
    var unreadThreads: Int { threads.filter(\.unread).count }
    func markThreadRead(_ item: ChatThreadItem) async {
        guard let orgId, let base else { return }
        if let i = threads.firstIndex(where: { $0.id == item.id }) { threads[i].unread = false }
        // Its replies in Activity are read too, and its first message where it named you.
        inbox = inbox.map { var i = $0; if i.unread && (i.message.parentId == item.parent.id || (i.message.id == item.parent.id && i.type != "reaction")) { i.unread = false }; return i }
        await ChatService.markThreadRead(orgId: orgId, channel: item.parent.channel, parentId: item.parent.id, base: base)
    }

    // MARK: Your sidebar

    func isStarred(_ view: String) -> Bool { sidebar.starred.contains(view) }
    func section(of view: String) -> ChatSidebar.Section? { sidebar.sections.first { $0.views.contains(view) } }
    /// Not starred and in none of your sections: where it always was.
    func isUnplaced(_ view: String) -> Bool { !isStarred(view) && section(of: view) == nil }
    func toggleStar(_ view: String) async {
        var next = sidebar
        if next.starred.contains(view) { next.starred.removeAll { $0 == view } } else { next.starred.append(view) }
        await saveSidebar(next)
    }
    func move(_ view: String, to sectionId: String?) async {
        var next = sidebar
        for i in next.sections.indices {
            next.sections[i].views.removeAll { $0 == view }
            if next.sections[i].id == sectionId { next.sections[i].views.append(view) }
        }
        await saveSidebar(next)
    }
    func newSection(_ name: String, with view: String?) async {
        var next = sidebar
        if let view { for i in next.sections.indices { next.sections[i].views.removeAll { $0 == view } } }
        next.sections.append(ChatSidebar.Section(id: String(UUID().uuidString.prefix(8)).lowercased(), name: name, views: view.map { [$0] } ?? []))
        await saveSidebar(next)
    }
    func removeSection(_ id: String) async {
        var next = sidebar
        next.sections.removeAll { $0.id == id }
        await saveSidebar(next)
    }
    private func saveSidebar(_ next: ChatSidebar) async {
        guard let orgId, let base else { return }
        let generation = scopeGeneration
        sidebar = next
        do {
            let saved = try await ChatService.saveSidebar(orgId: orgId, sidebar: next, base: base)
            guard generation == scopeGeneration else { return }
            sidebar = saved
            listRefresh.invalidateInFlight(.sidebar)
        } catch {
            if generation == scopeGeneration { self.error = error.localizedDescription }
        }
    }

    // MARK: Unread, forward

    /// Unread from this message on, on every device.
    func markUnread(_ m: ChatMessage) async {
        guard let orgId, let base else { return }
        do {
            let out = try await ChatService.markUnread(orgId: orgId, channel: m.channel, messageId: m.id, base: base)
            if out.thread != nil { await loadLists([.threads], policy: .changed) } else { reads[m.channel] = out.lastReadAt }
            Haptics.light()
        } catch { self.error = error.localizedDescription }
    }

    /// An unknown source stays link-only until its visibility is known.
    func isClosed(_ view: String) -> Bool {
        guard let source = conversation(for: view) else { return true }
        return source.kind != .channel || source.isPrivate
    }

    /// HTTPS, or in a debug build a Worker running on this machine.
    private static func fetchable(_ url: URL) -> Bool {
        if url.scheme == "https" { return true }
        #if DEBUG
        return url.scheme == "http" && (url.host == "127.0.0.1" || url.host == "localhost")
        #else
        return false
        #endif
    }

    /// Fetch only a fresh, authorized address. The signed request needs no session header.
    func readAttachment(_ file: ChatFile, origin: MediaScope) async -> Data? {
        guard isCurrent(origin), file.size > 0, file.size <= 25 * 1024 * 1024,
              let addresses = try? await ChatService.freshFileURLs(orgId: origin.orgId, ids: [file.id], base: origin.base),
              isCurrent(origin), let address = addresses[file.id],
              let url = URL(string: address.url, relativeTo: origin.base)?.absoluteURL,
              Self.fetchable(url),
              let (data, response) = try? await URLSession.shared.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200, data.count == file.size,
              isCurrent(origin) else { return nil }
        return data
    }

    struct ForwardLink {
        let url: URL
        let messageId: String
        let origin: MediaScope
    }

    func forwardLink(for message: ChatMessage) async -> ForwardLink? {
        guard let origin = mediaScope(message.channel), let url = await messageLink(message),
              isCurrent(origin), url.host != nil else { return nil }
        return ForwardLink(url: url, messageId: message.id, origin: origin)
    }

    struct Forward {
        let body: String
        let files: [ChatFile]

        init(_ message: ChatMessage, source: ChatConversation?, comment: String, link: URL, showPrivate: Bool) {
            var lines = [comment.trimmingCharacters(in: .whitespacesAndNewlines)]
            if let source, source.view == message.channel, (source.kind == .channel && !source.isPrivate) || showPrivate {
                if !message.body.isEmpty {
                    lines.append(message.body.components(separatedBy: "\n").map { "> \($0)" }.joined(separator: "\n"))
                }
                let who = message.isAI ? String(localized: "Your AI") : (message.authorName ?? String(localized: "a teammate"))
                lines.append(source.kind == .channel ? "— \(who), #\(source.name)" : "— \(who)")
                files = message.files ?? []
            } else {
                files = []
            }
            lines.append(link.absoluteString)
            body = lines.filter { !$0.isEmpty }.joined(separator: "\n")
        }
    }

    func forward(_ m: ChatMessage, to target: String, comment: String, webLink: ForwardLink?, showPrivate: Bool = false) async -> Bool {
        guard let webLink, webLink.messageId == m.id, webLink.origin.channel == m.channel,
              isCurrent(webLink.origin), let destination = mediaScope(target), target != m.channel else { return false }
        let source = conversation(for: m.channel)
        let post = Forward(m, source: source, comment: comment, link: webLink.url, showPrivate: showPrivate)
        func stillValid() -> Bool {
            let latest = messageChanges["\(m.channel)|\(m.id)"]?.message ?? currentMessage(m) ?? m
            return isCurrent(destination) && !latest.isDeleted && latest.body == m.body
                && latest.files?.map(\.id) == m.files?.map(\.id)
                && conversation(for: m.channel)?.isPrivate == source?.isPrivate
        }
        guard stillValid() else { return false }

        // Upload ids belong to one conversation. Request fresh read access
        // and copy files one at a time. Never send a partial set or a signed URL.
        var copies: [ChatFile] = []
        for file in post.files {
            guard stillValid(), let data = await readAttachment(file, origin: webLink.origin),
                  stillValid(), let copy = await upload(destination, data: data, type: file.type, name: file.name,
                                                       width: file.width, height: file.height) else { return false }
            copies.append(copy)
        }
        guard stillValid() else { return false }
        return await send(target, text: post.body, files: copies)
    }

    // MARK: A conversation

    // A history request can return after the deletion event.
    private func currentHistory(_ list: [ChatMessage]) -> [ChatMessage] {
        list.compactMap { row in
            guard let prior = messageChanges["\(row.channel)|\(row.id)"]?.message, prior.isDeleted else { return row }
            if prior.removedFromHistory { return nil }
            return row.isDeleted && (row.replyCount ?? 0) < (prior.replyCount ?? 0) ? row : prior
        }
    }

    func open(_ view: String) async {
        guard let orgId, let base else { return }
        let generation = scopeGeneration
        do {
            let list = try await ChatService.messages(orgId: orgId, channel: view, base: base)
            guard !Task.isCancelled, generation == self.scopeGeneration else { return }
            messages[view] = withHeld(currentHistory(list), view: view, thread: nil)
            more[view] = list.count >= page
            olderFailed.remove(view)
        } catch {
            guard !Task.isCancelled, generation == self.scopeGeneration else { return }
            // Not read: what was never shown stays new, here, on the other
            // devices and on the lock screen. Opening it again reads it.
            self.error = error.localizedDescription
            // What did not send is shown all the same, to send again.
            if messages[view] == nil { messages[view] = withHeld([], view: view, thread: nil) }
            return
        }
        // Visible content must not wait on acknowledgments or translations.
        Task { [weak self] in
            guard let self, generation == self.scopeGeneration else { return }
            await self.markRead(view)
        }
        Task { [weak self] in
            guard let self, generation == self.scopeGeneration else { return }
            await self.translate(view, self.messages[view] ?? [])
        }
    }

    /// Messages in another language, put into this reader's (translate.js).
    func translate(_ channel: String, _ list: [ChatMessage]) async {
        guard let orgId, let base else { return }
        let generation = scopeGeneration
        let reader = String((appState?.readerLanguageCode ?? "en").prefix(2)).lowercased()
        let tr = ChatTranslations.shared
        // This account's, in this workspace: what was kept on the phone
        // comes back before anything is asked for (#225).
        if let me = appState?.currentUser?.id { tr.use(scope: "\(me)|\(orgId)") }
        let want = tr.wanted(list, reader: reader)
        guard !want.isEmpty else { return }
        tr.retry = { [weak self] m in Task { await self?.translate(m.channel, [m]) } }
        tr.asking(want)
        // Every one, sixty to a request: a long history used to have its
        // first sixty sent and the rest marked asked and never sent.
        let batches = ChatTranslations.batches(want)
        for (i, asked) in batches.enumerated() {
            guard generation == scopeGeneration else { return }
            let got: ChatService.Translations
            do {
                got = try await ChatService.translate(orgId: orgId, channel: channel, ids: asked.map(\.id), locale: reader, base: base)
            } catch {
                // The rest were not asked about either: each fails the same
                // way, and may be asked about again.
                guard generation == scopeGeneration else { return }
                tr.answered(Array(batches[i...].joined()), error: ChatTranslateFailure.of(error))
                return
            }
            guard generation == scopeGeneration else { return }
            if got.off == true { tr.off = true; tr.answered(Array(batches[i...].joined()), error: nil, reasons: [:]); return }
            for m in asked { if let text = got.translations[m.id] { tr.store(m.id, from: m.body, text: text, lang: reader) } }
            tr.answered(asked, error: nil, reasons: got.failed ?? [:])
        }
    }

    func markRead(_ view: String) async {
        guard let orgId, let base else { return }
        reads[view] = ChatDates.string(.now)
        // Read here, so no longer new in Activity (a reply waits for its thread).
        inbox = inbox.map { var i = $0; if i.unread && i.message.channel == view && i.message.parentId == nil { i.unread = false }; return i }
        PushService.clearDelivered(channel: view, parentId: nil, orgId: orgId)
        await ChatService.markRead(orgId: orgId, channel: view, base: base)
    }

    /// A conversation's latest messages without reading it: Catch up shows
    /// them, and only a swipe to the right marks the conversation read.
    func peek(_ view: String) async -> [ChatMessage] {
        guard let orgId, let base else { return [] }
        let list = (try? await ChatService.messages(orgId: orgId, channel: view, base: base)) ?? []
        await translate(view, list)
        return list
    }
    /// When this person last read a conversation, as the server keeps it.
    func readAt(_ view: String) -> String? { reads[view] }

    /// Every conversation with something new, or an @ waiting for you.
    var freshViews: [String] {
        (channels + groupConversations + people + agentConversations).map(\.view)
            .filter { isFresh($0) || mentions(in: $0) > 0 }
    }
    /// Everything new, read at once — Slack's Mark all as read: those
    /// conversations, and Activity with them.
    func markEverythingRead() async {
        for view in freshViews { await markRead(view) }
        if unreadInbox > 0 { await markAllInboxRead() }
    }

    /// Activity items looked at: read here at once, and everywhere else.
    func seenInbox(_ ids: [String]) async {
        guard let orgId, let base else { return }
        let keys = Set(ids)
        guard inbox.contains(where: { $0.unread && keys.contains($0.id) }) else { return }
        inbox = inbox.map { var i = $0; if i.unread && keys.contains(i.id) { i.unread = false }; return i }
        let server = ids.filter { $0.hasPrefix("m:") || $0.hasPrefix("r:") }
        PushService.clearDelivered(messageIds: Self.messageIds(server))
        // A reply looked at here is read in its thread too: Threads agrees.
        if !server.isEmpty { threadsRead(await ChatService.markActivitySeen(orgId: orgId, items: server, base: base)) }
    }

    nonisolated static func messageIds(_ keys: [String]) -> [String] {
        keys.filter { $0.hasPrefix("m:") }.map { String($0.dropFirst(2)) }
    }

    /// A conversation once a thread in it is deleted: the replies sent to
    /// the conversation too went with the thread, so they go from here.
    nonisolated static func withoutReplies(of parentId: String, in list: [ChatMessage]) -> [ChatMessage] {
        list.filter { $0.parentId != parentId }
    }

    /// Activity's "Mark all as read": everything new there, and the threads
    /// its replies are in.
    func markAllInboxRead() async {
        guard let orgId, let base else { return }
        let keys = inbox.filter(\.unread).map(\.id)
        guard !keys.isEmpty else { return }
        inbox = inbox.map { var i = $0; i.unread = false; return i }
        PushService.clearDelivered(messageIds: Self.messageIds(keys))
        if let done = await ChatService.markAllActivityRead(orgId: orgId, base: base) { threadsRead(done.threads) } else { await loadLists([.inbox], policy: .changed) }
    }

    /// Threads' "Mark all as read": each thread read up to its newest reply,
    /// and those replies in Activity too.
    func markAllThreadsRead() async {
        guard let orgId, let base else { return }
        let open = threads.filter(\.unread)
        guard !open.isEmpty else { return }
        threadsRead(open.map { ChatService.ThreadRead(thread: $0.parent.id, lastReadAt: $0.lastReplyAt) })
        for t in open { PushService.clearDelivered(channel: t.parent.channel, parentId: t.parent.id, orgId: orgId) }
        if await ChatService.markAllThreadsRead(orgId: orgId, base: base) == nil { await loadLists([.threads], policy: .changed) }
    }

    /// Threads read up to a point, wherever that was done: each one whose
    /// newest reply is no later is no longer new.
    func threadsRead(_ read: [ChatService.ThreadRead]) {
        guard !read.isEmpty else { return }
        threads = Self.readThrough(threads, read)
        // Their replies, no later than that, are read in Activity too.
        let upTo = Dictionary(read.map { ($0.thread, $0.lastReadAt) }, uniquingKeysWith: { a, b in max(a, b) })
        inbox = inbox.map { var i = $0; if i.unread, let p = i.message.parentId, let at = upTo[p], (i.at ?? i.message.createdAt) <= at { i.unread = false }; return i }
    }

    nonisolated static func readThrough(_ threads: [ChatThreadItem], _ read: [ChatService.ThreadRead]) -> [ChatThreadItem] {
        let upTo = Dictionary(read.map { ($0.thread, $0.lastReadAt) }, uniquingKeysWith: { a, b in max(a, b) })
        return threads.map { var t = $0; if t.unread, let at = upTo[t.parent.id], t.lastReplyAt <= at { t.unread = false }; return t }
    }

    /// The page before the oldest message shown; true when one came. One at
    /// a time per conversation. A page that could not be read is not the
    /// start of the conversation: `more` stays as it was, and the failure is
    /// kept for the top of the conversation to offer Try again.
    @discardableResult
    func loadOlder(_ view: String) async -> Bool {
        guard more[view] == true, !olderLoading.contains(view), let first = messages[view]?.first, let orgId, let base else { return false }
        let scope = self.scope
        olderLoading.insert(view)
        olderFailed.remove(view)
        defer { if scope == self.scope { olderLoading.remove(view) } }
        do {
            let older = try await ChatService.messages(orgId: orgId, channel: view, before: first.createdAt, beforeId: first.id, base: base)
            guard scope == self.scope else { return false }
            let known = Set((messages[view] ?? []).map(\.id))
            messages[view] = currentHistory(older).filter { !known.contains($0.id) } + (messages[view] ?? [])
            more[view] = older.count >= page
            return !older.isEmpty
        } catch {
            if scope == self.scope { olderFailed.insert(view) }
            return false
        }
    }

    /// Older pages, read until a message is among them — a search result or
    /// an Activity entry further back than the newest page — for at most
    /// `pages` of them. False when it is not found that far back.
    @discardableResult
    func loadUntil(_ view: String, contains id: String, pages: Int = 20) async -> Bool {
        func here() -> Bool { messages[view]?.contains(where: { $0.id == id }) == true }
        for _ in 0..<pages {
            if here() { return true }
            // A page the top of the list already asked for is waited for,
            // not asked for twice.
            while olderLoading.contains(view) && !Task.isCancelled { try? await Task.sleep(for: .milliseconds(100)) }
            if here() { return true }
            guard !Task.isCancelled, await loadOlder(view) else { break }
        }
        return here()
    }

    /// A message one of the workspace's data rules warned about, held while
    /// the person decides whether to send it anyway.
    struct DataRuleWarning: Identifiable {
        let id = UUID()
        let view: String
        let text: String
        let decide: Bool
        let parentId: String?
        var alsoChannel = false
        var clientId: String? = nil
        var replyTo: ChatQuote? = nil
        let at: Date?
        let files: [ChatFile]
        let rules: [String]
        var draftRevision: UUID? = nil
        var generation: UUID? = nil
    }
    @Published var dataWarning: DataRuleWarning?
    /// Why a message could not be sent at all: a data rule that blocks.
    @Published var dataBlocked: String?

    /// What a message on its way was sent with, to send it again (#212):
    /// kept on the phone until the server has it (#342).
    private var heldSends: [String: ChatOutbox.Entry] = [:] {
        didSet { if outboxLoaded { ChatOutbox.save(heldSends) } }
    }
    private var outboxLoaded = false

    /// Whether a send that did not go is kept in the conversation, failed,
    /// to send again — so its words need not come back to the box.
    func isHeld(_ clientId: String) -> Bool {
        if case .failed = ChatSends.shared.states[clientId] { return true }
        return false
    }

    /// Yours, drawn the moment it is sent: faded, under the send's own id,
    /// until the server's copy takes its place.
    private func drawSending(_ h: ChatOutbox.Entry) {
        ChatSends.shared.states[h.clientId] = .pending
        let m = heldMessage(h)
        if let parentId = h.parentId, thread?.parent.id == parentId, !(thread?.replies.contains { $0.id == h.clientId } ?? false) { thread?.replies.append(m) }
        if h.parentId == nil || h.alsoChannel, messages[h.view] != nil, !(messages[h.view]?.contains { $0.id == h.clientId } ?? false) { messages[h.view]?.append(m) }
    }

    /// A message not yet on the server, as the conversation draws it.
    private func heldMessage(_ h: ChatOutbox.Entry) -> ChatMessage {
        let me = members.first { $0.mine }
        return ChatMessage(id: h.clientId, channel: h.view, kind: "message", body: h.text, authorName: me?.name, authorRef: me?.ref, mine: true,
                           createdAt: h.createdAt, parentId: h.parentId, files: h.files.isEmpty ? nil : h.files,
                           alsoChannel: h.parentId != nil && h.alsoChannel ? true : nil, replyTo: h.replyTo)
    }

    /// What the server sent for a conversation or a thread, and after it
    /// this account's messages there that have not reached it: a reload, or
    /// the app closed and opened again, does not lose them (#342).
    private func withHeld(_ list: [ChatMessage], view: String, thread parentId: String?) -> [ChatMessage] {
        guard let orgId, let me = appState?.currentUser?.id else { return list }
        let known = Set(list.map(\.id))
        let held = ChatOutbox.held(heldSends, user: me, orgId: orgId, view: view, thread: parentId).filter { !known.contains($0.clientId) }
        for h in held where ChatSends.shared.states[h.clientId] == nil {
            // Kept from before the app was last closed: not sent, to send again.
            ChatSends.shared.states[h.clientId] = .failed(h.reason ?? String(localized: "The app closed before it was sent."))
        }
        return (list + held.map { heldMessage($0) }).map { message in
            var m = applyingReactionChanges(to: message)
            if let q = m.replyTo, !q.deleted, let fresh = quoteUpdates["\(m.channel)|\(q.id)"] { m.replyTo = fresh }
            if let q = m.threadParent, !q.deleted, let fresh = quoteUpdates["\(m.channel)|\(q.id)"] { m.threadParent = fresh }
            return m
        }
    }

    /// The server has it: its copy where ours was, and up to full opacity.
    private func landed(_ clientId: String, as m: ChatMessage) {
        ChatSends.shared.states[clientId] = nil
        heldSends[clientId] = nil
        var copy = m
        copy.mine = true
        if let i = thread?.replies.firstIndex(where: { $0.id == clientId }) {
            if thread?.replies.contains(where: { $0.id == m.id }) == true { thread?.replies.remove(at: i) } else { thread?.replies[i] = copy }
        }
        if var list = messages[m.channel], let i = list.firstIndex(where: { $0.id == clientId }) {
            if list.contains(where: { $0.id == m.id }) { list.remove(at: i) } else { list[i] = copy }
            messages[m.channel] = list
        }
        upsert(m)
        ChatSends.shared.landed(m.id)
    }

    private func takeBack(_ clientId: String) {
        ChatSends.shared.states[clientId] = nil
        heldSends[clientId] = nil
        thread?.replies.removeAll { $0.id == clientId }
        for (k, list) in messages where list.contains(where: { $0.id == clientId }) { messages[k] = list.filter { $0.id != clientId } }
    }

    /// A failed one, sent again under the same id: a send that in fact
    /// landed comes back as the message already posted.
    ///
    /// Only by the account, and into the workspace, it was written in: from
    /// anywhere else it would go out as somebody else, or into another
    /// workspace's channel of the same name (#331).
    func sendAgain(_ clientId: String) async {
        guard let h = heldSends[clientId], h.user == appState?.currentUser?.id, h.orgId == orgId else { return }
        _ = await send(h.view, text: h.text, decide: h.decide, parentId: h.parentId, alsoChannel: h.alsoChannel, replyTo: h.replyTo, files: h.files, clientId: clientId)
    }
    /// A failed one, thrown away.
    func throwAway(_ clientId: String) { if isHeld(clientId) { takeBack(clientId) } }

    /// Capture a tap before the task starts. A second tap, a discarded
    /// draft or a change of workspace must not submit different content.
    func sendDraft(_ view: String, parentId: String? = nil, draft: ChatDraftAttachments, revision: UUID,
                   decide: Bool = false, alsoChannel: Bool = false, replyTo: ChatQuote? = nil, at: Date? = nil,
                   acknowledged: Bool = false, clientId: String? = nil) async -> Bool {
        guard draft === composer(view, parentId: parentId), draft.revision == revision,
              draft.uploading == 0, draft.unavailable.isEmpty else { return false }
        let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty || !draft.files.isEmpty, at == nil || draft.files.isEmpty else { return false }
        let id = clientId ?? draft.retryId ?? ChatService.newClientId()
        let sent = await send(view, text: text, decide: decide, parentId: parentId, alsoChannel: alsoChannel,
                              replyTo: replyTo, at: at, files: draft.files, acknowledged: acknowledged, clientId: id, draft: draft)
        return sent || isHeld(id)
    }

    @discardableResult
    func send(_ view: String, text: String, decide: Bool = false, parentId: String? = nil, alsoChannel: Bool = false, replyTo: ChatQuote? = nil, at: Date? = nil, files: [ChatFile] = [], acknowledged: Bool = false, clientId: String? = nil, draft: ChatDraftAttachments? = nil) async -> Bool {
        guard let orgId, let base, let me = appState?.currentUser?.id else { return false }
        let generation = scopeGeneration
        let token = SessionStore.sessionToken
        let retrying = clientId.flatMap { heldSends[$0] } != nil
        // A reply is to something said now; one written for later is not.
        let replyTo = at == nil ? replyTo : nil
        // A scheduled one is not in the conversation until its time.
        let drawn = at == nil ? clientId : nil
        if let drawn {
            let held = ChatOutbox.Entry(clientId: drawn, user: me, orgId: orgId, view: view, text: text, decide: decide, parentId: parentId,
                                        alsoChannel: alsoChannel, files: files, replyTo: replyTo,
                                        createdAt: heldSends[drawn]?.createdAt ?? ISO8601DateFormatter().string(from: Date()), reason: nil)
            heldSends[drawn] = held
            drawSending(held)
        }
        let previous = draft?.content
        draft?.reset()
        let cleared = draft?.revision

        // A refusal returns the whole draft or leaves the failed send in
        // the outbox. Never splice old files into a newer message.
        func returnToComposer(_ reason: String) -> Bool {
            let current = generation == scopeGeneration && token == SessionStore.sessionToken
            if let drawn, heldSends[drawn] == nil { return false }
            if let draft, let previous, let cleared, current, draft.restore(previous, ifUnchanged: cleared, retryId: drawn) {
                if let drawn { takeBack(drawn) }
                return true
            }
            if let drawn {
                if draft != nil || retrying {
                    heldSends[drawn]?.reason = reason
                    ChatSends.shared.states[drawn] = .failed(reason)
                } else { takeBack(drawn) }
            }
            return current && draft == nil
        }

        do {
            let sent = try await ChatService.send(orgId: orgId, channel: view, body: text, decide: decide, parentId: parentId, alsoChannel: alsoChannel, replyTo: replyTo?.id, sendAt: at, files: files.map(\.id), acknowledged: acknowledged, clientId: clientId, base: base)
            // Answered after a switch to another workspace or account: it is
            // there, and nothing of it is drawn here.
            guard generation == scopeGeneration, token == SessionStore.sessionToken else {
                if let drawn { heldSends[drawn] = nil; ChatSends.shared.states[drawn] = nil }
                return true
            }
            if let s = sent.scheduled {
                listRefresh.invalidate(.scheduled)
                scheduled.removeAll { $0.id == s.id }
                scheduled.append(s)
                scheduled.sort { $0.sendAt < $1.sendAt }
            }
            if let m = sent.message {
                if m.parentId != nil { listRefresh.invalidate(.threads) }
                if let drawn { landed(drawn, as: m) } else { upsert(m) }
            } else if let drawn { takeBack(drawn) }
            if sent.deciding == true { thinking[view] = "reading" }
            Haptics.success()
            // Said something: an answer is now worth being told about, so
            // this is when iOS is asked, once (#236).
            if at == nil { Task { await PushService.shared.requestAuthorizationIfEarned() } }
            return true
        } catch ChatService.Failure.dataRule(let blocked, let rules, _) {
            guard returnToComposer(String(localized: "That did not work. Try again.")) else { return false }
            let what = rules.map { NSLocalizedString($0, comment: "") }.joined(separator: ", ")
            if blocked {
                dataBlocked = String(localized: "This can't be sent here: it looks like it contains \(what). Take it out and try again.")
            } else {
                dataWarning = DataRuleWarning(view: view, text: text, decide: decide, parentId: parentId, alsoChannel: alsoChannel, clientId: clientId, replyTo: replyTo, at: at, files: files, rules: rules, draftRevision: draft?.revision, generation: generation)
            }
            return false
        } catch {
            // Not reached — the network, the server, too busy — it stays in
            // the conversation, failed, to send again. Refused outright (the
            // sign-in, the words), it is taken back and its words return to
            // the box.
            let reached: Bool
            switch error {
            case ChatService.Failure.server(let status, _): reached = status >= 400 && status < 500 && status != 408 && status != 429
            case ChatService.Failure.notSignedIn: reached = true
            default: reached = false
            }
            if !reached, let drawn {
                guard heldSends[drawn] != nil else { return false }
                ChatSends.shared.states[drawn] = .failed(error.localizedDescription)
                heldSends[drawn]?.reason = error.localizedDescription
            } else if returnToComposer(error.localizedDescription) {
                self.error = error.localizedDescription
                if case ChatService.Failure.server(409, _) = error, !files.isEmpty {
                    await draft?.refresh(store: self, channel: view)
                }
            }
            return false
        }
    }

    /// The warned-about message, sent after all.
    func sendAnyway(_ w: DataRuleWarning) async -> Bool {
        guard w.generation == scopeGeneration else { return false }
        dataWarning = nil
        if let revision = w.draftRevision {
            return await sendDraft(w.view, parentId: w.parentId, draft: composer(w.view, parentId: w.parentId),
                                   revision: revision, decide: w.decide, alsoChannel: w.alsoChannel, replyTo: w.replyTo,
                                   at: w.at, acknowledged: true, clientId: w.clientId)
        }
        return await send(w.view, text: w.text, decide: w.decide, parentId: w.parentId, alsoChannel: w.alsoChannel, replyTo: w.replyTo, at: w.at, files: w.files, acknowledged: true, clientId: w.clientId)
    }

    /// Bound before picker loading/export begins, never retargeted after a wait.
    struct MediaScope: Equatable {
        let generation: UUID
        let user: String
        let orgId: String
        let base: URL
        let channel: String
        let token: String
    }
    func mediaScope(_ channel: String) -> MediaScope? {
        guard let user = appState?.currentUser?.id, let orgId, let base, let token = SessionStore.sessionToken else { return nil }
        return MediaScope(generation: scopeGeneration, user: user, orgId: orgId, base: base, channel: channel, token: token)
    }
    func isCurrent(_ origin: MediaScope) -> Bool {
        !Task.isCancelled && origin.generation == scopeGeneration && origin.user == appState?.currentUser?.id && origin.orgId == orgId && origin.base == base && origin.token == SessionStore.sessionToken
    }
    func upload(_ origin: MediaScope, data: Data, type: String, name: String, width: Int? = nil, height: Int? = nil) async -> ChatFile? {
        guard isCurrent(origin) else { return nil }
        do {
            let file = try await ChatService.upload(orgId: origin.orgId, channel: origin.channel, data: data, type: type, name: name, width: width, height: height, base: origin.base, token: origin.token)
            return isCurrent(origin) ? file : nil
        } catch {
            if isCurrent(origin) { self.error = error.localizedDescription }
            return nil
        }
    }

    /// A conversation with several people: the same people, the same one.
    func startGroup(_ refs: [String]) async -> String? {
        guard let orgId, let base else { return nil }
        do {
            let view = try await ChatService.startGroup(orgId: orgId, refs: refs, base: base)
            if view.hasPrefix("g:"), !groups.contains(where: { $0.view == view }) { groups.append(ChatGroup(view: view, refs: refs)) }
            return view
        } catch { self.error = error.localizedDescription; return nil }
    }

    /// True only when the server has the new words: anything else leaves
    /// the edit open, its words where they were, to save again.
    func edit(_ m: ChatMessage, to text: String) async -> Bool {
        guard let orgId, let base else { return false }
        let scope = self.scope
        do {
            guard let out = try await ChatService.edit(orgId: orgId, channel: m.channel, messageId: m.id, body: text, base: base) else { return false }
            upsert(out, askedIn: scope)
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }
    func delete(_ m: ChatMessage) async {
        guard let orgId, let base else { return }
        let scope = self.scope
        do {
            let out = try await ChatService.delete(orgId: orgId, channel: m.channel, messageId: m.id, base: base)
            guard scope == self.scope else { return }
            upsert(out.message)
            if let parent = out.parent { upsert(parent) }
        } catch { if scope == self.scope { self.error = error.localizedDescription } }
    }
    private struct ReactionChange {
        let desired: Bool
        let myRef: String
        var shown: Bool
        var status: String
    }
    private var reactionChanges: [String: ReactionChange] = [:]
    private func reactionKey(_ m: ChatMessage, _ emoji: String) -> String { "\(m.channel)|\(m.id)|\(emoji)" }
    private func currentMessage(_ m: ChatMessage) -> ChatMessage? {
        if thread?.parent.channel == m.channel {
            if thread?.parent.id == m.id { return thread?.parent }
            if let reply = thread?.replies.first(where: { $0.id == m.id }) { return reply }
        }
        if let message = messages[m.channel]?.first(where: { $0.id == m.id }) { return message }
        if let parent = threads.first(where: { $0.parent.channel == m.channel && $0.parent.id == m.id })?.parent { return parent }
        return threads.flatMap(\.replies).first { $0.channel == m.channel && $0.id == m.id }
    }
    private func applyingReactionChanges(to m: ChatMessage) -> ChatMessage {
        reactionChanges.reduce(m) { message, item in
            let prefix = "\(m.channel)|\(m.id)|"
            guard item.key.hasPrefix(prefix), !m.isDeleted else { return message }
            return message.settingReaction(String(item.key.dropFirst(prefix.count)), mine: item.value.shown, myRef: item.value.myRef, status: item.value.status)
        }
    }
    private func setOwnReaction(_ m: ChatMessage, _ emoji: String, mine: Bool, myRef: String, status: String? = nil) {
        guard let current = currentMessage(m), !current.isDeleted else { return }
        upsert(current.settingReaction(emoji, mine: mine, myRef: myRef, status: status), recordChange: false)
    }
    /// A timeout may have committed the toggle. Read before any retry.
    private func reconcileReaction(_ m: ChatMessage, _ emoji: String, generation: UUID) async -> Bool? {
        guard let orgId, let base, let change = reactionChanges[reactionKey(m, emoji)] else { return nil }
        let key = reactionKey(m, emoji)
        reactionChanges[key]?.status = "pending"
        setOwnReaction(m, emoji, mine: change.shown, myRef: change.myRef, status: "pending")
        do {
            let found: ChatMessage?
            if let parent = m.parentId {
                found = try await ChatService.threadReference(orgId: orgId, channel: m.channel, parentId: parent, messageId: m.id, base: base)
            } else {
                found = try await ChatService.thread(orgId: orgId, channel: m.channel, messageId: m.id, base: base).parent
            }
            guard generation == scopeGeneration else { return nil }
            guard let found, !found.isDeleted else {
                reactionChanges[key] = nil
                if let found { upsert(found) }
                return nil
            }
            let mine = found.reactions?.first(where: { $0.emoji == emoji }).map { $0.refs.contains(change.myRef) } ?? false
            reactionChanges[key] = nil
            setOwnReaction(m, emoji, mine: mine, myRef: change.myRef)
            return mine
        } catch {
            guard generation == scopeGeneration else { return nil }
            reactionChanges[key]?.status = "failed"
            setOwnReaction(m, emoji, mine: change.shown, myRef: change.myRef, status: "failed")
            self.error = String(localized: "Reaction could not be confirmed. Tap its retry icon to check again.")
            return nil
        }
    }
    func react(_ m: ChatMessage, _ emoji: String) async {
        guard let orgId, let base, let myRef, let current = currentMessage(m), !current.isDeleted else { return }
        let generation = scopeGeneration
        let key = reactionKey(m, emoji)
        let desired: Bool
        let previous: Bool
        if let change = reactionChanges[key] {
            guard change.status == "failed" else { return }
            guard let confirmed = await reconcileReaction(m, emoji, generation: generation), generation == scopeGeneration else { return }
            // The first toggle already reached the server: retry only confirmed it.
            guard confirmed != change.desired else { return }
            previous = confirmed
            desired = change.desired
        } else {
            previous = current.reactions?.first(where: { $0.emoji == emoji })?.mine ?? false
            desired = !previous
        }
        Haptics.light()
        reactionChanges[key] = ReactionChange(desired: desired, myRef: myRef, shown: desired, status: "pending")
        setOwnReaction(m, emoji, mine: desired, myRef: myRef, status: "pending")
        do {
            guard let out = try await ChatService.react(orgId: orgId, channel: m.channel, messageId: m.id, emoji: emoji, base: base) else { throw ChatService.Failure.server(0, nil) }
            guard generation == scopeGeneration else { return }
            reactionChanges[key] = nil
            if out.isDeleted { upsert(out); return }
            // The full response can predate another reaction's response/event.
            // Settle our bit only, keeping every other current reaction intact.
            setOwnReaction(m, emoji, mine: desired, myRef: myRef)
        } catch {
            guard generation == scopeGeneration else { return }
            let definite: Bool
            switch error {
            case ChatService.Failure.notSignedIn: definite = true
            case ChatService.Failure.server(let status, _): definite = (400..<500).contains(status) && status != 408
            default: definite = false
            }
            if definite {
                reactionChanges[key]?.shown = previous
                reactionChanges[key]?.status = "failed"
                setOwnReaction(m, emoji, mine: previous, myRef: myRef, status: "failed")
                self.error = String(localized: "Reaction was not saved. Tap its retry icon to try again.")
            } else {
                _ = await reconcileReaction(m, emoji, generation: generation)
            }
        }
    }
    /// Take the link cards off your own message, for everyone.
    func hidePreviews(_ m: ChatMessage) async {
        guard let orgId, let base else { return }
        let scope = self.scope
        do { if let out = try await ChatService.hidePreviews(orgId: orgId, channel: m.channel, messageId: m.id, base: base) { upsert(out, askedIn: scope) } }
        catch { self.error = error.localizedDescription }
    }
    func togglePin(_ m: ChatMessage) async {
        guard let orgId, let base else { return }
        let scope = self.scope
        do { if let out = try await ChatService.pin(orgId: orgId, channel: m.channel, messageId: m.id, pinned: m.pinned != true, base: base) { upsert(out, askedIn: scope) } }
        catch { self.error = error.localizedDescription }
    }
    func decide(_ m: ChatMessage) async {
        guard let orgId, let base else { return }
        do { try await ChatService.decide(orgId: orgId, channel: m.channel, messageId: m.id, base: base); thinking[m.channel] = "reading" }
        catch { self.error = error.localizedDescription }
    }
    func saveForLater(_ m: ChatMessage, remindAt: Date?) async {
        guard let orgId, let base else { return }
        do { try await ChatService.saveForLater(orgId: orgId, channel: m.channel, messageId: m.id, remindAt: remindAt, base: base); Haptics.success(); await loadLists([.later], policy: .changed) }
        catch { self.error = error.localizedDescription }
    }
    func finishLater(_ item: ChatSaved) async {
        guard let orgId, let base else { return }
        saved.removeAll { $0.id == item.id }
        try? await ChatService.finishLater(orgId: orgId, id: item.id, base: base)
    }
    /// What became of a scheduled message asked to be cancelled.
    enum ScheduledCancel: Equatable {
        case cancelled
        /// The server no longer had it waiting: already sent, or cancelled before.
        case alreadyGone
        /// Not known to be cancelled: it stays scheduled, and will be sent.
        case failed
        /// Being cancelled already.
        case busy
    }
    /// Scheduled messages being cancelled: still listed until the server says.
    @Published private(set) var cancelling: Set<String> = []

    /// Taken off the schedule only once the server has done so: a failure
    /// leaves it listed, since it will still be sent at its time.
    func cancelScheduled(_ s: ChatScheduled) async -> ScheduledCancel {
        guard let orgId, let base else { return .failed }
        guard !cancelling.contains(s.id) else { return .busy }
        let generation = scopeGeneration
        cancelling.insert(s.id)
        defer {
            if generation == scopeGeneration { cancelling.remove(s.id) }
        }
        let result: ScheduledCancel
        do {
            try await ChatService.cancelScheduled(orgId: orgId, id: s.id, base: base)
            result = .cancelled
        } catch ChatService.Failure.server(404, _) {
            result = .alreadyGone
        } catch {
            return .failed
        }
        if generation == scopeGeneration {
            listRefresh.invalidate(.scheduled)
            scheduled.removeAll { $0.id == s.id }
        }
        return result
    }
    func setPref(_ view: String, level: String) async {
        guard let orgId, let base else { return }
        // "default" is no setting; "all" is every post, to the phone too.
        if level == "default" { prefs[view] = nil } else { prefs[view] = level }
        try? await ChatService.setPref(orgId: orgId, channel: view, level: level, base: base)
    }
    /// One navigation owns its loading state. A late A cannot replace B,
    /// including A -> B -> A and a workspace switched away and back.
    @discardableResult
    func openThread(channel: String, parentId: String, cachedParent: ChatMessage? = nil) async -> Bool {
        let navigation = UUID()
        threadNavigation = navigation
        threadTarget = (channel, parentId)
        let generation = scopeGeneration
        let requestedBase = base
        let cached = viewKey(parentId).flatMap { threadCache[$0] }
        let priorRange = viewKey(parentId).flatMap { threadRanges[$0] }
        let latest = messageChanges["\(channel)|\(parentId)"]?.message
        if latest?.removedFromHistory == true { closeThread(); return false }
        let head = latest?.isDeleted == true ? latest : cachedParent ?? cached?.parent ?? messages[channel]?.first { $0.id == parentId } ?? threads.first { $0.parent.channel == channel && $0.parent.id == parentId }?.parent
        let kept = cached?.replies ?? threads.first { $0.parent.channel == channel && $0.parent.id == parentId }?.replies ?? []
        thread = head.map { ChatThread(parent: $0, replies: withHeld(kept, view: channel, thread: parentId), more: cached?.more, nextCursor: cached?.nextCursor) }
        threadOlderLoading = false; threadOlderFailed = false
        referenceNavigation = UUID()
        threadReference = nil; threadReferenceId = nil; threadReferenceLoading = false; threadReferenceFailed = false
        let reference = threadJump
        let revision = messageRevision
        threadFailed = false
        threadLoading = true
        let first = await readThread(channel: channel, parentId: parentId)
        guard !Task.isCancelled, generation == scopeGeneration, navigation == threadNavigation, requestedBase == base else { return false }
        guard let first else { threadLoading = false; threadFailed = true; return false }
        let connected = await reconnectThread(first, to: priorRange, navigation: navigation, generation: generation)
        guard !Task.isCancelled, generation == scopeGeneration, navigation == threadNavigation, requestedBase == base else { return false }
        threadLoading = false
        guard let connected, let read = mergingChanges(into: connected.thread, after: revision) else { threadFailed = true; return false }
        // A retained prefix must end before a known server-order boundary.
        // Everything else in the reread suffix is current data or is gone.
        let olderOrder: [String]
        if read.more == true, let first = connected.fetchedOrder.first, let priorRange,
           let boundary = priorRange.orderedIds.firstIndex(of: first) {
            olderOrder = Array(priorRange.orderedIds[..<boundary])
        } else { olderOrder = [] }
        let visibleIds = Set(read.replies.map(\.id))
        let retainedIds = Set(olderOrder)
        let missing = (priorRange?.ids ?? []).subtracting(retainedIds).subtracting(visibleIds)
        let keptById = Dictionary(kept.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        for id in missing {
            var deleted = keptById[id] ?? ChatMessage(id: id, channel: channel, kind: "message", body: "", mine: false,
                                                       createdAt: read.parent.createdAt, parentId: parentId, alsoChannel: true)
            deleted.deleted = true
            upsert(deleted)
        }
        if read.parent.isDeleted { upsert(read.parent) }
        let refreshed = refreshedThread(read, keeping: thread, olderIds: retainedIds, range: olderOrder.isEmpty ? nil : priorRange)
        recordThreadRange(refreshed, serverOrder: olderOrder + connected.fetchedOrder)
        thread = refreshed
        if let reference, reference != parentId, !(thread?.replies.contains { $0.id == reference } ?? false) {
            threadJump = nil
            threadReferenceId = reference; threadReferenceLoading = true
            Task { [weak self] in
                guard let self, navigation == self.threadNavigation else { return }
                await self.loadThreadReference(reference)
            }
        }
        Task { [weak self] in
            guard let self, generation == self.scopeGeneration else { return }
            await self.translate(channel, [read.parent] + read.replies)
        }
        return true
    }

    /// Bridge missed newest pages before treating cached history as contiguous.
    /// Old content stays visible during this bounded-page catch-up and retry.
    private func reconnectThread(_ first: ThreadRead, to priorRange: ThreadRange?, navigation: UUID, generation: UUID) async -> ThreadRead? {
        var result = first
        var fetchedOrder = first.fetchedOrder
        var fetchedIds = first.fetchedIds
        var cursors: Set<String> = []
        while let priorRange, result.thread.more == true,
              fetchedOrder.first.map({ !priorRange.ids.contains($0) }) ?? true {
            guard let cursor = result.thread.nextCursor, !cursor.isEmpty, cursors.insert(cursor).inserted,
                  !Task.isCancelled, navigation == threadNavigation, generation == scopeGeneration else { return nil }
            guard let page = await readThread(channel: result.thread.parent.channel, parentId: result.thread.parent.id, before: cursor) else { return nil }
            guard !Task.isCancelled, navigation == threadNavigation, generation == scopeGeneration else { return nil }
            guard page.thread.more != true || !page.fetchedIds.subtracting(fetchedIds).isEmpty else { return nil }
            let known = Set(result.thread.replies.map(\.id))
            result.thread.replies = page.thread.replies.filter { !known.contains($0.id) } + result.thread.replies
            result.thread.parent = page.thread.parent
            result.thread.more = page.thread.more
            result.thread.nextCursor = page.thread.nextCursor
            fetchedOrder = page.fetchedOrder.filter { !fetchedIds.contains($0) } + fetchedOrder
            fetchedIds.formUnion(page.fetchedIds)
        }
        result.thread.replies = orderedReplies(result.thread.replies)
        return ThreadRead(thread: result.thread, fetchedOrder: fetchedOrder)
    }

    /// A fresh newest page keeps already loaded older pages and local sends.
    private func refreshedThread(_ fresh: ChatThread, keeping kept: ChatThread?, olderIds: Set<String>, range: ThreadRange?) -> ChatThread {
        guard let kept, kept.parent.id == fresh.parent.id, kept.parent.channel == fresh.parent.channel else {
            return ChatThread(parent: applyingReactionChanges(to: fresh.parent), replies: withHeld(fresh.replies, view: fresh.parent.channel, thread: fresh.parent.id), more: fresh.more, nextCursor: fresh.nextCursor)
        }
        let serverIds = Set(fresh.replies.map(\.id))
        let older = kept.replies.filter { olderIds.contains($0.id) && !serverIds.contains($0.id) && !$0.id.hasPrefix("tmp-") }
        let replies = orderedReplies(older + fresh.replies)
        return ChatThread(parent: applyingReactionChanges(to: fresh.parent), replies: withHeld(fresh.more == true ? replies : fresh.replies, view: fresh.parent.channel, thread: fresh.parent.id), more: range == nil ? fresh.more : range?.more, nextCursor: range == nil ? fresh.nextCursor : range?.nextCursor)
    }

    func loadOlderThread() async {
        guard let shown = thread, shown.hasOlder, let cursor = shown.nextCursor, !threadOlderLoading else { return }
        let navigation = threadNavigation
        let generation = scopeGeneration
        threadOlderLoading = true; threadOlderFailed = false
        let page = await readThread(channel: shown.parent.channel, parentId: shown.parent.id, before: cursor)
        guard !Task.isCancelled, navigation == threadNavigation, generation == scopeGeneration, var current = thread else { return }
        threadOlderLoading = false
        guard let page, page.thread.nextCursor != cursor else { threadOlderFailed = true; return }
        let older = page.thread
        let known = Set(current.replies.map(\.id))
        let added = older.replies.filter { !known.contains($0.id) }
        current.replies = withHeld(orderedReplies(added + current.replies), view: current.parent.channel, thread: current.parent.id)
        current.more = older.more; current.nextCursor = older.nextCursor
        let priorOrder = viewKey(current.parent.id).flatMap { threadRanges[$0]?.orderedIds } ?? []
        recordThreadRange(current, serverOrder: page.fetchedOrder + priorOrder.filter { !page.fetchedIds.contains($0) })
        thread = current
        Task { [weak self] in
            guard let self, generation == self.scopeGeneration else { return }
            await self.translate(shown.parent.channel, added)
        }
    }

    /// Context lives outside the contiguous reply pages and never advances read state.
    func loadThreadReference(_ id: String) async {
        guard let shown = thread, let orgId, let base else { return }
        let request = UUID()
        referenceNavigation = request
        let navigation = threadNavigation
        let generation = scopeGeneration
        let revision = messageRevision
        threadReference = nil; threadReferenceId = id; threadReferenceLoading = true; threadReferenceFailed = false
        do {
            var found = try await ChatService.threadReference(orgId: orgId, channel: shown.parent.channel, parentId: shown.parent.id, messageId: id, base: base)
            guard !Task.isCancelled, request == referenceNavigation, navigation == threadNavigation, generation == scopeGeneration, thread?.parent.id == shown.parent.id else { return }
            threadReferenceLoading = false
            if let update = messageChanges["\(found.channel)|\(found.id)"], update.revision > revision { found = update.message }
            if let quote = found.replyTo, let current = quoteUpdates["\(found.channel)|\(quote.id)"] { found.replyTo = current }
            guard found.id == id, found.channel == shown.parent.channel, found.parentId == shown.parent.id, !found.isDeleted else { threadReferenceFailed = true; return }
            threadReference = found
        } catch {
            guard request == referenceNavigation, navigation == threadNavigation, generation == scopeGeneration else { return }
            threadReferenceLoading = false; threadReferenceFailed = true
        }
    }

    func openThread(_ m: ChatMessage) async {
        await openThread(channel: m.channel, parentId: m.parentId ?? m.id, cachedParent: m.parentId == nil ? m : nil)
    }

    func retryThread() async {
        guard let target = threadTarget else { return }
        await openThread(channel: target.channel, parentId: target.parentId)
    }

    /// Closing the sheet invalidates pending navigation without marking it read.
    func closeThread() {
        referenceNavigation = UUID()
        threadReference = nil; threadReferenceId = nil; threadReferenceLoading = false; threadReferenceFailed = false
        threadOlderLoading = false; threadOlderFailed = false
        threadTarget = nil
        threadNavigation = UUID()
        threadLoading = false
        threadFailed = false
        thread = nil
        threadJump = nil
    }
    /// The open thread, read up to its newest reply: one that came while it
    /// was in front of you. Opening it was the only read before, so a reply
    /// watched as it arrived stayed new, its notification stayed on the lock
    /// screen, and the other devices kept calling it unread.
    func readOpenThread() async {
        guard let orgId, let base, let t = thread else { return }
        let newest = t.replies.filter { !$0.id.hasPrefix("tmp-") }.map(\.createdAt).max() ?? t.parent.createdAt
        guard !newest.isEmpty, newest > (threadReadTo[t.parent.id] ?? "") else { return }
        threadReadTo[t.parent.id] = newest
        inbox = inbox.map { var i = $0; if i.unread && i.message.parentId == t.parent.id && i.message.createdAt <= newest { i.unread = false }; return i }
        if let i = threads.firstIndex(where: { $0.parent.id == t.parent.id }), threads[i].lastReplyAt <= newest { threads[i].unread = false }
        PushService.clearDelivered(channel: t.parent.channel, parentId: t.parent.id, orgId: orgId, readUpTo: ChatDates.parse(newest))
        await ChatService.markThreadRead(orgId: orgId, channel: t.parent.channel, parentId: t.parent.id, at: newest, base: base)
    }
    func pins(_ view: String) async -> [ChatMessage] {
        guard let orgId, let base else { return [] }
        return (try? await ChatService.pins(orgId: orgId, channel: view, base: base)) ?? []
    }
    func search(_ query: String) async -> [ChatMessage] {
        guard let orgId, let base, query.trimmingCharacters(in: .whitespaces).count >= 2 else { return [] }
        return (try? await ChatService.search(orgId: orgId, query: query, base: base)) ?? []
    }
    /// Rename a channel (`b:<slug>`); nil when done, else what went wrong.
    func renameChannel(_ view: String, to name: String) async -> String? {
        guard let orgId, let base, view.hasPrefix("b:") else { return String(localized: "That did not save.") }
        let generation = scopeGeneration
        do {
            let list = try await ChatService.renameChannel(orgId: orgId, slug: String(view.dropFirst(2)), name: name, base: base)
            guard generation == scopeGeneration else { return nil }
            businesses = list
            listRefresh.invalidateInFlight(.channels)
            return nil
        } catch { return error.localizedDescription }
    }
    /// Leave a private channel; nil when done, else what went wrong.
    func leaveChannel(_ view: String) async -> String? {
        guard let orgId, let base else { return String(localized: "That did not work. Try again.") }
        let generation = scopeGeneration
        do {
            try await ChatService.leaveChannel(orgId: orgId, channel: view, base: base)
            guard generation == scopeGeneration else { return nil }
            listRefresh.invalidate(.later)
            saved.removeAll { $0.message.channel == view }
            await loadLists([.overview, .channels, .sidebar, .threads, .inbox, .later], policy: .changed)
            return nil
        } catch { return error.localizedDescription }
    }
    /// Archive a channel; nil when done, else what went wrong.
    func archiveChannel(_ view: String) async -> String? {
        guard let orgId, let base, view.hasPrefix("b:") else { return String(localized: "That did not work. Try again.") }
        let generation = scopeGeneration
        do {
            let list = try await ChatService.archiveChannel(orgId: orgId, slug: String(view.dropFirst(2)), base: base)
            guard generation == scopeGeneration else { return nil }
            businesses = list
            await loadLists([.overview, .channels, .sidebar, .threads, .inbox], policy: .changed)
            return nil
        } catch { return error.localizedDescription }
    }
    func archivedChannels() async -> [ChatService.ArchivedChannel] {
        guard let orgId, let base else { return [] }
        return (try? await ChatService.archivedChannels(orgId: orgId, base: base)) ?? []
    }
    /// Bring an archived channel back; nil when done, else what went wrong.
    func unarchiveChannel(_ slug: String) async -> String? {
        guard let orgId, let base else { return String(localized: "That did not work. Try again.") }
        let generation = scopeGeneration
        do {
            let list = try await ChatService.unarchiveChannel(orgId: orgId, slug: slug, base: base)
            guard generation == scopeGeneration else { return nil }
            businesses = list
            await loadLists([.overview, .channels, .sidebar, .threads, .inbox], policy: .changed)
            return nil
        } catch { return error.localizedDescription }
    }
    /// The web app's address for a conversation, as the web copies it.
    func conversationLink(_ view: String) async -> URL? {
        guard let base, let web = await ChatJamLink.webURL(base: base) else { return nil }
        return Self.conversationLink(web: web, view: view)
    }
    nonisolated static func conversationLink(web: URL, view: String) -> URL? {
        // encodeURIComponent's set: ASCII letters and digits only, so a
        // channel named in Japanese ("b:日報") is percent-encoded as the web does.
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
        guard let encoded = view.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        return URL(string: "\(web.absoluteString)/#/c/\(encoded)")
    }

    func createChannel(_ name: String) async {
        guard let orgId, let base else { return }
        let generation = scopeGeneration
        do {
            let list = try await ChatService.createChannel(orgId: orgId, name: name, base: base)
            guard generation == scopeGeneration else { return }
            businesses = list
            listRefresh.invalidateInFlight(.channels)
        } catch {
            if generation == scopeGeneration { self.error = error.localizedDescription }
        }
    }
    func clip(_ view: String, items: [ChatMessage], instruction: String) async -> Bool {
        guard let orgId, let base else { return false }
        do {
            let out = try await ChatService.clip(orgId: orgId, channel: view, items: items.map { ($0.channel, $0.id) }, instruction: instruction, base: base)
            if let m = out.message { upsert(m) }
            thinking[view] = "reading"
            return true
        } catch { self.error = error.localizedDescription; return false }
    }
    /// A profile read before, to draw at once.
    func cachedProfile(_ ref: String) -> ChatProfile? {
        viewKey("profile:" + ref).flatMap { profiles[$0]?.profile }
    }
    /// The profile from the server — or, read within the last half minute,
    /// the one already here.
    func profile(_ ref: String) async -> ChatProfile? {
        guard let orgId, let base else { return nil }
        let key = viewKey("profile:" + ref)
        if let key, let kept = profiles[key], Date().timeIntervalSince(kept.at) < 30 { return kept.profile }
        guard let fresh = try? await ChatService.profile(orgId: orgId, ref: ref, base: base) else { return nil }
        if let key { profiles[key] = (fresh, Date()) }
        return fresh
    }

    /// A slash command: done here, with a line only you see.
    func command(_ view: String, name: String, rest: String) async -> String? {
        guard let orgId, let base else { return nil }
        switch name {
        case "remember":
            guard !rest.isEmpty else { return String(localized: "Write the rule after /remember.") }
            do { try await ChatService.remember(orgId: orgId, text: rest, base: base); return String(localized: "Added to the playbook: “\(rest)”") }
            catch { return error.localizedDescription }
        case "routine":
            guard !rest.isEmpty else { return String(localized: "Say what and when after /routine — e.g. every Monday at 9 summarise last week.") }
            do {
                let when = try await ChatService.routine(orgId: orgId, text: rest, locale: appState?.readerLanguageCode ?? "en", base: base)
                return String(localized: "Your AI will do this \(when).")
            } catch { return error.localizedDescription }
        default:
            return String(localized: "/\(name) is not a command. Try /decide, /remember, /routine or /schedule.")
        }
    }

    // MARK: Live

    /// A message the server answered with, unless the account or workspace
    /// has changed since it was asked: then it belongs to the other one.
    private func upsert(_ m: ChatMessage, askedIn scope: String) {
        if scope == self.scope { upsert(m) }
    }

    /// A changed or new message, wherever it shows.
    func upsert(_ incoming: ChatMessage, recordChange: Bool = true) {
        // A delayed edit or delete response must not restore a deleted body
        // or reopen an empty thread. Deleted starters accept no new replies.
        if let prior = messageChanges["\(incoming.channel)|\(incoming.id)"]?.message, prior.isDeleted {
            guard incoming.isDeleted, (incoming.replyCount ?? 0) <= (prior.replyCount ?? 0) else { return }
        }
        var m = incoming
        if let myRef {
            if m.authorRef == myRef { m.mine = true }
            m.reactions = m.reactions?.map { var r = $0; r.mine = r.refs.contains(myRef); return r }
        }
        if recordChange {
            messageRevision += 1
            messageChanges["\(m.channel)|\(m.id)"] = (messageRevision, m)
        }
        if m.isDeleted { reactionChanges = reactionChanges.filter { !$0.key.hasPrefix("\(m.channel)|\(m.id)|") } }
        refreshQuotes(from: m)
        m = applyingReactionChanges(to: m)
        // Ours, brought by the socket before the answer to the send: in the
        // place of the copy on its way, not beside it.
        if !m.isDeleted, m.mine, !m.id.hasPrefix("tmp-"), let held = heldSends.first(where: { id, h in
            h.orgId == orgId && h.view == m.channel && h.text == m.body && h.parentId == m.parentId && ChatSends.shared.states[id] == .pending
        })?.key, !(messages[m.channel]?.contains { $0.id == m.id } ?? false), !(thread?.replies.contains { $0.id == m.id } ?? false) {
            return landed(held, as: m)
        }
        if threadReference?.channel == m.channel && threadReference?.id == m.id { threadReference = m.isDeleted ? nil : m; threadReferenceFailed = m.isDeleted }
        for key in Array(threadCache.keys) {
            guard var cached = threadCache[key], cached.parent.channel == m.channel else { continue }
            if cached.parent.id == m.id && !m.removedFromHistory { cached.parent = m }
            if m.isDeleted { cached.replies.removeAll { $0.id == m.id } }
            else if let i = cached.replies.firstIndex(where: { $0.id == m.id }) { cached.replies[i] = m }
            threadCache[key] = cached
        }
        if m.removedFromHistory, m.parentId == nil {
            threads.removeAll { $0.parent.channel == m.channel && $0.parent.id == m.id }
            if let key = viewKey(m.id) { threadCache[key] = nil; threadRanges[key] = nil }
        }
        for i in threads.indices where threads[i].parent.channel == m.channel {
            if threads[i].parent.id == m.id {
                threads[i].parent = m
                if let count = m.replyCount { threads[i].replyCount = count }
            }
            if m.isDeleted { threads[i].replies.removeAll { $0.id == m.id } }
            else if let j = threads[i].replies.firstIndex(where: { $0.id == m.id }) { threads[i].replies[j] = m }
        }
        if let parent = m.parentId {
            if thread?.parent.id == parent {
                if m.isDeleted { thread?.replies.removeAll { $0.id == m.id } }
                else if let i = thread?.replies.firstIndex(where: { $0.id == m.id }) { thread?.replies[i] = m }
                else { thread?.replies.append(m) }
            }
            // Sent to the conversation too: there as well.
            guard m.alsoChannel == true else { return }
        }
        var list = messages[m.channel] ?? []
        if let i = list.firstIndex(where: { $0.id == m.id }) {
            if m.removedFromHistory { list.remove(at: i) } else { list[i] = m }
        } else if !m.isDeleted {
            list.append(m)
            if !m.mine { activity[m.channel] = ChatActivity(channel: m.channel, lastAt: m.createdAt, preview: String(m.body.prefix(120)), lastBy: m.authorName) }
        }
        if m.removedFromHistory, m.parentId == nil { list = Self.withoutReplies(of: m.id, in: list) }
        if messages[m.channel] != nil { messages[m.channel] = list }
        if thread?.parent.id == m.id {
            if m.removedFromHistory { closeThread() } else { thread?.parent = m }
        }
    }

    private var quoteUpdates: [String: ChatQuote] = [:]
    func quote(of original: ChatMessage) -> ChatQuote {
        quoteUpdates["\(original.channel)|\(original.id)"] ?? ChatQuote(of: currentMessage(original) ?? original)
    }
    private func refreshQuotes(from original: ChatMessage) {
        let quote = ChatQuote(of: original)
        quoteUpdates["\(original.channel)|\(original.id)"] = quote
        let refresh: (ChatMessage) -> ChatMessage = { $0.refreshingQuotes(from: original, using: quote) }
        // History is keyed by the requested view. The Worker can return the
        // canonical DM channel even when the request used the member: alias.
        let channel = original.channel
        let dmAliasPrefix = "dm:member:"
        let alias: String?
        if channel.hasPrefix(dmAliasPrefix) {
            alias = "dm:" + channel.dropFirst(dmAliasPrefix.count)
        } else if channel.hasPrefix("dm:") {
            alias = dmAliasPrefix + channel.dropFirst("dm:".count)
        } else {
            alias = nil
        }
        if let list = messages[channel] { messages[channel] = list.map(refresh) }
        if let alias, let list = messages[alias] { messages[alias] = list.map(refresh) }
        for key in Array(threadCache.keys) {
            guard var cached = threadCache[key],
                  cached.parent.channel == channel || cached.parent.channel == alias else { continue }
            cached.parent = refresh(cached.parent); cached.replies = cached.replies.map(refresh)
            threadCache[key] = cached
        }
        if let reference = threadReference { threadReference = refresh(reference) }
        threads = threads.map { var t = $0; t.parent = refresh(t.parent); t.replies = t.replies.map(refresh); return t }
        if var t = thread { t.parent = refresh(t.parent); t.replies = t.replies.map(refresh); thread = t }
        for id in Array(heldSends.keys) {
            guard let h = heldSends[id], h.user == appState?.currentUser?.id, h.orgId == orgId, h.view == original.channel, h.replyTo?.id == original.id else { continue }
            heldSends[id]?.replyTo = quote
        }
        if dataWarning?.view == original.channel, dataWarning?.replyTo?.id == original.id { dataWarning?.replyTo = quote }
    }

    private var inboxRefresh: Task<Void, Never>?
    private var inboxRefreshNeeded = false
    private var threadsRefreshNeeded = false

    private func scheduleInboxRefresh(threads: Bool) {
        inboxRefreshNeeded = true
        threadsRefreshNeeded = threadsRefreshNeeded || threads
        guard inboxRefresh == nil else { return }
        let generation = scopeGeneration
        inboxRefresh = Task { [weak self] in
            while let self, self.scopeGeneration == generation, self.inboxRefreshNeeded {
                try? await Task.sleep(for: .milliseconds(800))
                guard !Task.isCancelled, self.scopeGeneration == generation else { return }
                self.inboxRefreshNeeded = false
                let refreshThreads = self.threadsRefreshNeeded
                self.threadsRefreshNeeded = false
                async let activity: Void = self.loadLists([.inbox], policy: .changed)
                if refreshThreads { await self.loadThreads(policy: .changed) }
                await activity
            }
            if self?.scopeGeneration == generation { self?.inboxRefresh = nil }
        }
    }

    private func receiveMessage(_ data: Data?) {
        struct Envelope: Decodable { let message: ChatMessage; let inboxScoped: Bool? }
        guard let data, let event = try? JSONDecoder().decode(Envelope.self, from: data) else { return }
        let m = event.message
        upsert(m)
        let generation = scopeGeneration
        Task {
            guard generation == scopeGeneration else { return }
            await translate(m.channel, [m])
        }
        if m.isAI { thinking[m.channel] = nil }
        if m.isAgent, let id = m.agent?.id {
            var list = agentTyping[m.channel] ?? []
            list.removeAll { $0.agent.id == id }
            agentTyping[m.channel] = list.isEmpty ? nil : list
        }
        var changed: Set<ChatListRefresh.List> = []
        // Somebody started a group with you: it joins the list.
        if m.channel.hasPrefix("g:"), !groups.contains(where: { $0.view == m.channel }) { changed.insert(.overview) }
        if event.inboxScoped == true {
            // The server tells each affected reader on its own. A removed
            // mention or keyword may no longer match there.
            if let parent = m.parentId, m.isDeleted || m.editedAt != nil,
               threads.contains(where: { $0.parent.id == parent }) || inbox.contains(where: { $0.message.id == m.id }) {
                scheduleInboxRefresh(threads: true)
            }
        } else {
            let mine = m.mine || (myRef != nil && m.authorRef == myRef)
            let repliedToMe = myRef != nil && m.replyTo?.authorRef == myRef
            if (!mine && (m.parentId != nil || repliedToMe || m.body.contains("@") || m.body.contains("＠")))
                || (mine && m.reactions?.isEmpty == false)
                || inbox.contains(where: { $0.message.id == m.id }) {
                changed.insert(.inbox)
            }
            // Your own reply can add someone else's thread to Threads.
            if m.parentId != nil { changed.insert(.threads) }
        }
        if !changed.isEmpty { refreshAfterChange(changed) }
    }

    private func receiveProgress(_ data: Data?) {
        guard let data, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let channel = json["channel"] as? String, let step = json["step"] as? String else { return }
        // One of the team's agents, not @AI: its own line, not the card steps.
        if let a = json["agent"] as? [String: Any], let face = ChatAgentFace.live(a) {
            var list = agentTyping[channel] ?? []
            list.removeAll { $0.agent.id == face.id }
            if step != "done" && step != "failed" {
                list.append(ChatAgentTyping(agent: face, parentId: json["parentId"] as? String))
            }
            agentTyping[channel] = list.isEmpty ? nil : list
            return
        }
        thinking[channel] = (step == "done" || step == "failed") ? nil : step
    }

    // MARK: Drafts, per conversation, on this device

    struct Destination: Hashable, Codable {
        let view: String
        var parentId: String? = nil
    }
    private var composers: [Destination: ChatDraftAttachments] = [:]
    private var draftKey: String { "chat.draft.composers.\(scope)" }
    private var savedDrafts: [Destination: ChatDraftAttachments.Content] = [:]
    /// Old text-only thread drafts, by parent: their key never named the
    /// conversation, so each waits for its thread to be opened.
    private var legacyThreadDrafts: [String: String] = [:]

    private func loadDrafts() {
        composers.removeAll()
        savedDrafts.removeAll()
        legacyThreadDrafts.removeAll()
        guard !scope.hasPrefix("|"), !scope.hasSuffix("|") else { return }
        if let data = UserDefaults.standard.data(forKey: draftKey),
           let records = try? JSONDecoder().decode([Destination: ChatDraftAttachments.Content].self, from: data) {
            savedDrafts = records
        }
        migrateLegacyDrafts()
        for destination in savedDrafts.keys {
            composers[destination] = makeComposer(destination)
        }
    }

    /// Text-only drafts from before files could be attached, moved once
    /// as the workspace's drafts load rather than while a list draws.
    private func migrateLegacyDrafts() {
        guard let org = scope.split(separator: "|", omittingEmptySubsequences: false).last, !org.isEmpty else { return }
        let defaults = UserDefaults.standard
        let prefix = "chat.draft.\(org)."
        var moved = false
        for (key, value) in defaults.dictionaryRepresentation() where key.hasPrefix(prefix) {
            guard let text = value as? String else { continue }
            let view = String(key.dropFirst(prefix.count))
            guard !view.isEmpty else { continue }
            if view.hasPrefix("thread:") {
                let parent = String(view.dropFirst("thread:".count))
                if !parent.isEmpty { legacyThreadDrafts[parent] = text }
                continue
            }
            let destination = Destination(view: view)
            if savedDrafts[destination]?.isEmpty ?? true, !text.isEmpty {
                savedDrafts[destination] = ChatDraftAttachments.Content(text: text)
                moved = true
            }
            defaults.removeObject(forKey: key)
        }
        if moved, let data = try? JSONEncoder().encode(savedDrafts) { defaults.set(data, forKey: draftKey) }
    }

    private func makeComposer(_ destination: Destination) -> ChatDraftAttachments {
        ChatDraftAttachments(content: savedDrafts[destination] ?? .init()) { [weak self, scopeGeneration] content in
            guard let self, self.scopeGeneration == scopeGeneration,
                  !self.scope.hasPrefix("|"), !self.scope.hasSuffix("|") else { return }
            self.savedDrafts[destination] = content.isEmpty ? nil : content
            if self.savedDrafts.isEmpty { UserDefaults.standard.removeObject(forKey: self.draftKey) }
            else if let data = try? JSONEncoder().encode(self.savedDrafts) { UserDefaults.standard.set(data, forKey: self.draftKey) }
        }
    }

    func composer(_ view: String, parentId: String? = nil) -> ChatDraftAttachments {
        let destination = Destination(view: view, parentId: parentId)
        if let draft = composers[destination] { return draft }
        // An old thread draft, now that its conversation is known. It goes
        // into what the composer starts with, so nothing observed changes.
        if let parentId, !view.isEmpty, let text = legacyThreadDrafts.removeValue(forKey: parentId),
           let org = scope.split(separator: "|", omittingEmptySubsequences: false).last, !org.isEmpty {
            if savedDrafts[destination]?.isEmpty ?? true, !text.isEmpty {
                savedDrafts[destination] = ChatDraftAttachments.Content(text: text)
                if let data = try? JSONEncoder().encode(savedDrafts) { UserDefaults.standard.set(data, forKey: draftKey) }
            }
            UserDefaults.standard.removeObject(forKey: "chat.draft.\(org).thread:\(parentId)")
        }
        let draft = makeComposer(destination)
        composers[destination] = draft
        return draft
    }

    // These make a composer, which changes nothing observed: reading one
    // from a list is what tells that list when its conversation gains text.
    func draft(_ view: String) -> String { composer(view).text }
    func setDraft(_ view: String, _ text: String) { composer(view).text = text }
    func hasDraft(_ view: String) -> Bool { !composer(view).isEmpty }

    struct Draft: Identifiable {
        let conversation: ChatConversation
        let id: Destination
        let text: String
        let hasFiles: Bool
    }
    var drafts: [Draft] { drafts(in: channels + groupConversations + people + agentConversations) }

    func drafts(in conversations: [ChatConversation]) -> [Draft] {
        for c in conversations { _ = composer(c.view) }
        let grouped = Dictionary(grouping: composers, by: { $0.key.view })
        return conversations.flatMap { c in
            (grouped[c.view] ?? []).compactMap { destination, draft -> Draft? in
                guard !draft.isEmpty else { return nil }
                return Draft(conversation: c, id: destination, text: draft.text,
                             hasFiles: !draft.files.isEmpty || draft.uploading > 0)
            }.sorted { ($0.id.parentId ?? "") < ($1.id.parentId ?? "") }
        }
    }
    /// What you said, newest first.
    func loadSent() async -> [ChatMessage] {
        guard let orgId, let base else { return [] }
        return (try? await ChatService.sent(orgId: orgId, base: base)) ?? []
    }
}
