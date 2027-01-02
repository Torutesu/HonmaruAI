import Foundation
import os

// Channels you can talk in, as the Worker serves them to the web: a
// business's channel (`b:<slug>`), a direct conversation (`dm:<ref>`), and
// everything Slack lets you do to a message. The phone speaks the same
// routes; nothing here is computed that the Worker does not also know.

struct ChatReaction: Codable, Hashable {
    let emoji: String
    var count: Int
    var refs: [String]
    var mine: Bool
    /// Local feedback only; absent from the server's reaction contract.
    var status: String? = nil
}

/// A file or a picture on a message. `url` is a signed address — on the
/// media origin, or a path on the API resolved against its base — good
/// until `expiresAt` (ms). A file is kept by `id`; ChatMediaURLs renews its
/// address before it runs out.
struct ChatFile: Codable, Identifiable, Hashable {
    let id: String
    let name: String
    let type: String
    let size: Int
    let width: Int?
    let height: Int?
    let url: String
    var expiresAt: Double? = nil

    var isPicture: Bool { ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/heic", "image/heif"].contains(type) }
    func address(base: URL) -> URL? { URL(string: url, relativeTo: base)?.absoluteURL }
}

/// One of the workspace's own emoji: `:name:`, drawn from a picture only
/// this workspace has.
struct ChatEmoji: Codable, Identifiable, Hashable {
    let name: String
    let url: String
    var id: String { name }
}

/// A group DM: three to nine people, `g:<id>`.
struct ChatGroup: Codable, Hashable {
    let view: String
    let refs: [String]
}

struct ChatMessage: Codable, Identifiable, Hashable {
    let id: String
    var channel: String
    var kind: String
    var body: String
    var authorName: String?
    var authorRef: String?
    /// The author's photo, when they have one.
    var authorAvatar: String?
    var mine: Bool
    var cardId: String?
    var createdAt: String
    var editedAt: String?
    var deleted: Bool?
    /// The language it is written in; nil when there is nothing to
    /// translate. A reader in another language sees it translated.
    var lang: String?
    var parentId: String?
    var replyCount: Int?
    var lastReplyAt: String?
    var replyRefs: [String]?
    var pinned: Bool?
    /// Its author took the link cards off.
    var previewsHidden: Bool?
    var reactions: [ChatReaction]?
    var files: [ChatFile]?
    /// Set when one of the team's agents wrote it: its name and face.
    var agent: ChatAgentFace?
    /// A thread reply sent to the conversation as well: read in its thread
    /// and in the conversation.
    var alsoChannel: Bool?
    /// With `alsoChannel`, in the conversation: how the thread it answers
    /// begins, as that message is now.
    var threadParent: ChatQuote?
    /// Said by an agent for a person who was mentioned: whose agent it is.
    var onBehalfOf: ChatOnBehalfOf?
    /// An inline reply: the message it answers, as that message is now.
    var replyTo: ChatQuote?

    var canEditText: Bool { mine && kind == "message" && !isDeleted && !id.hasPrefix("tmp-") }
    var copyableText: String? { isDeleted || body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : body }
    var copyableImages: [ChatFile] { isDeleted ? [] : (files ?? []).filter(\.isPicture) }
    var isAI: Bool { kind == "ai" }
    /// Written by an agent the team made ("@hayao"), not by a person.
    var isAgent: Bool { kind == "agent" }
    var isDeleted: Bool { deleted == true }
    var removedFromHistory: Bool { isDeleted && (parentId != nil || (replyCount ?? 0) == 0) }
    var date: Date { ChatDates.messageDate(createdAt) }
}

/// The person an agent's message was said for.
struct ChatOnBehalfOf: Codable, Hashable {
    let name: String?
    let ref: String?
}

/// What a message shows of another one it points at: who said it and how
/// it began, or only that it is gone.
struct ChatQuote: Codable, Hashable {
    let id: String
    let kind: String?
    let authorName: String?
    let authorRef: String?
    let excerpt: String
    let deleted: Bool
}

extension ChatQuote {
    /// The quote of a message on screen, as a reply to it carries it until
    /// the server's copy arrives — the Worker's quoteOf: one line of its
    /// words, cut at 120 characters, or the file it carries.
    init(of m: ChatMessage) {
        if m.isDeleted {
            self.init(id: m.id, kind: nil, authorName: nil, authorRef: nil, excerpt: "", deleted: true)
            return
        }
        let words = m.body.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let text = words.isEmpty ? (m.files?.first.map { "📎 \($0.name)" } ?? "") : words
        let excerpt = text.count > 120 ? String(text.prefix(119)).trimmingCharacters(in: .whitespaces) + "…" : text
        self.init(id: m.id, kind: m.kind, authorName: m.isAI ? nil : m.authorName, authorRef: m.isAI ? nil : m.authorRef, excerpt: excerpt, deleted: false)
    }
}

/// Refresh references even when the changed original is outside the loaded page.
extension ChatMessage {
    func refreshingQuotes(from original: ChatMessage, using quote: ChatQuote? = nil) -> ChatMessage {
        guard channel == original.channel else { return self }
        let updatesReply = replyTo?.id == original.id
        let updatesParent = threadParent?.id == original.id
        guard updatesReply || updatesParent else { return self }
        let fresh = quote ?? ChatQuote(of: original)
        var copy = self
        if updatesReply { copy.replyTo = fresh }
        if updatesParent { copy.threadParent = fresh }
        return copy
    }

    /// Change only our membership; other people's concurrent reactions survive.
    func settingReaction(_ emoji: String, mine: Bool, myRef: String, status: String? = nil) -> ChatMessage {
        var copy = self
        var list = reactions ?? []
        let index = list.firstIndex { $0.emoji == emoji }
        var reaction = index.map { list[$0] } ?? ChatReaction(emoji: emoji, count: 0, refs: [], mine: false)
        let wasMine = reaction.mine
        reaction.refs.removeAll { $0 == myRef }
        if mine { reaction.refs.append(myRef) }
        reaction.count = max(0, reaction.count + (mine ? 1 : 0) - (wasMine ? 1 : 0))
        reaction.mine = mine
        reaction.status = status
        if let index { list.remove(at: index) }
        if reaction.count > 0 || status != nil { list.insert(reaction, at: min(index ?? list.count, list.count)) }
        copy.reactions = list
        return copy
    }
}

struct ChatMemberStatus: Codable, Hashable {
    let emoji: String?
    let text: String?
    let until: String?
}

struct ChatMember: Codable, Identifiable, Hashable {
    let ref: String
    let name: String
    let title: String?
    let mine: Bool
    let loginHash: String?
    let handle: String?
    let status: ChatMemberStatus?
    let awayUntil: String?
    /// Their photo, when they have one: uploaded, or their GitHub avatar.
    var avatarUrl: String? = nil
    var id: String { ref }
}

struct ChatActivity: Codable, Hashable {
    let channel: String
    let lastAt: String
    let preview: String
    let lastBy: String?
}

struct ChatBusiness: Codable, Identifiable, Hashable {
    let slug: String
    let name: String
    /// A private channel: only its members see it at all.
    var isPrivate: Bool?
    var id: String { slug }

    enum CodingKeys: String, CodingKey { case slug, name, isPrivate = "private" }
}

struct ChatMine: Codable, Hashable {
    let status: ChatMemberStatus?
    let awayUntil: String?
    let delegateRef: String?
}

struct ChatOverview: Codable {
    let activity: [ChatActivity]
    let members: [ChatMember]
    let reads: [String: String]?
    let prefs: [String: String]?
    let mine: ChatMine?
    let groups: [ChatGroup]?
    /// The agents you can call here. Absent from an older Worker.
    let agents: [ChatAgent]?
}

/// An agent as a message carries it: who wrote the reply.
struct ChatAgentFace: Codable, Hashable {
    let id: String
    let handle: String
    let name: String
    let emoji: String?
    /// A picture in place of the emoji, when somebody gave it one.
    var avatarUrl: String? = nil

    var glyph: String { ChatAgent.glyph(emoji) }

    /// The agent named in a live "is writing" event, picture and all: the
    /// line it shows is drawn with the same face as its answer will be.
    static func live(_ a: [String: Any]) -> ChatAgentFace? {
        guard let id = a["id"] as? String else { return nil }
        return ChatAgentFace(id: id, handle: a["handle"] as? String ?? "", name: a["name"] as? String ?? "",
                             emoji: a["emoji"] as? String, avatarUrl: a["avatarUrl"] as? String)
    }
}

/// An agent the team wrote: "@hayao" answers as its Markdown instructions
/// say. The overview sends only who it is; `/channels/agents` sends the
/// rest — its instructions, who made it, what you may do to it, the file.
struct ChatAgent: Codable, Identifiable, Hashable {
    let id: String
    let handle: String
    let name: String
    let emoji: String?
    let description: String?
    /// "team" (anyone may call and improve it) or "personal" (only yours).
    let scope: String?
    let instructions: String?
    let preset: String?
    let createdBy: String?
    let createdByName: String?
    let mine: Bool?
    let updatedByName: String?
    let updatedAt: String?
    let canEdit: Bool?
    let canDelete: Bool?
    /// The agent as a .md file: front matter, then its instructions.
    let markdown: String?
    /// The channels it was added to, as you see them.
    var channels: [String]? = nil
    /// Someone else's agent, callable only in those channels.
    var placed: Bool? = nil
    /// A picture in place of the emoji, when somebody gave it one.
    var avatarUrl: String? = nil

    var isPersonal: Bool { scope == "personal" }
    var glyph: String { Self.glyph(emoji) }
    static func glyph(_ emoji: String?) -> String {
        guard let e = emoji?.trimmingCharacters(in: .whitespaces), !e.isEmpty else { return "🤖" }
        return e
    }
}

/// An agent most teams want, to add and then change.
struct ChatAgentPreset: Codable, Identifiable, Hashable {
    let id: String
    let handle: String
    let emoji: String?
    let name: String
    let description: String
    let instructions: String
}

struct ChatActivityItem: Codable, Identifiable, Hashable {
    /// Its name on the server, the same on every device (`m:` or `r:`).
    var key: String?
    let type: String
    let message: ChatMessage
    var unread: Bool
    /// For a keyword: which of yours was said.
    var keyword: String?
    var at: String?
    var emoji: String?
    var id: String { key ?? "\(type)-\(message.id)-\(emoji ?? "")-\(at ?? "")" }
}

/// A conversation's shared document.
struct ChatCanvas: Codable, Hashable {
    let body: String
    let version: Int
    let updatedBy: String?
    let updatedAt: String?
}

struct ChatCanvasRevision: Codable, Hashable, Identifiable {
    let version: Int
    let updatedBy: String?
    let updatedAt: String
    var id: Int { version }
}

/// A link kept at the top of a conversation.
struct ChatBookmark: Codable, Identifiable, Hashable {
    let id: String
    let title: String
    let url: String
    let addedBy: String?
    let mine: Bool
}

/// One place this account is signed in.
struct SignedInSession: Codable, Identifiable, Hashable {
    let ref: String
    let client: String?
    let device: String
    /// "iphone" / "ipad" for the app; otherwise the browser and the system,
    /// each a proper name, for a sentence in the reader's language.
    var app: String?
    var browser: String?
    var os: String?
    let place: String?
    let createdAt: String
    let lastSeenAt: String
    let current: Bool
    var id: String { ref }
}

/// A thread you are in, for Threads: its first message, the last replies.
struct ChatThreadItem: Codable, Identifiable, Hashable {
    var parent: ChatMessage
    var replies: [ChatMessage]
    var replyCount: Int
    let lastReplyAt: String
    var unread: Bool
    var id: String { parent.id }
}

/// A user group: "@handle" names everyone in it.
struct ChatUserGroup: Codable, Identifiable, Hashable {
    let handle: String
    let name: String
    let refs: [String]
    var id: String { handle }
}

/// Your own sidebar: starred conversations and sections you made.
struct ChatSidebar: Codable, Hashable {
    struct Section: Codable, Hashable, Identifiable {
        let id: String
        var name: String
        var views: [String]
    }
    var starred: [String] = []
    var sections: [Section] = []
    /// The order the person dragged their channels into, on the web.
    var order: [String]? = nil
}

struct ChatThread: Codable {
    var parent: ChatMessage
    var replies: [ChatMessage]
    /// Absent on older backends, which return the complete thread.
    var more: Bool? = nil
    var nextCursor: String? = nil
    var hasOlder: Bool { more == true && nextCursor?.isEmpty == false }
}

/// New servers return one reference; older servers return their complete thread.
struct ChatThreadReferenceResponse: Decodable {
    let reference: ChatMessage?
    let parent: ChatMessage?
    let replies: [ChatMessage]?

    func message(channel: String, parentId: String, messageId: String) throws -> ChatMessage {
        let found: ChatMessage?
        if let reference { found = reference }
        else if parent?.id == parentId && parent?.channel == channel { found = replies?.first { $0.id == messageId } }
        else { found = nil }
        guard let found, found.id == messageId, found.channel == channel, found.parentId == parentId, !found.isDeleted else {
            throw ChatService.Failure.server(404, nil)
        }
        return found
    }
}

struct ChatScheduled: Codable, Identifiable, Hashable {
    let id: String
    let body: String
    let sendAt: String
    let channel: String?
    let parentId: String?
}

struct ChatSaved: Codable, Identifiable, Hashable {
    let id: String
    let remindAt: String?
    let remindedAt: String?
    let message: ChatMessage
}

struct ChatProfile: Codable, Hashable {
    struct Stats: Codable, Hashable { let waiting: Int; let decided90d: Int; let medianMinutes: Int? }
    let ref: String
    let name: String
    let handle: String?
    let title: String
    let timezone: String?
    let status: ChatMemberStatus?
    let awayUntil: String?
    let mine: Bool?
    let stats: Stats
}

/// What the AI is doing with a message it was asked to decide from.
struct ChatProgress: Hashable {
    let channel: String
    let step: String
}

enum ChatDates {
    private static let withFraction: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let plain = ISO8601DateFormatter()

    // Store absolute instants and serialize access to the shared formatters.
    // The row still groups and displays these dates using the current calendar.
    private static let messageDates = OSAllocatedUnfairLock(initialState: [String: Date]())
    private static let messageDateLimit = 1024

    static func messageDate(_ timestamp: String) -> Date {
        // Leave unusually long inputs to the parser without retaining their strings.
        guard timestamp.utf8.count <= 64 else { return parse(timestamp) ?? .distantPast }
        return messageDates.withLock { dates in
            if let date = dates[timestamp] { return date }
            let date = parseTimestamp(timestamp) ?? .distantPast
            if dates.count == messageDateLimit { dates.removeAll(keepingCapacity: true) }
            dates[timestamp] = date
            return date
        }
    }

    static func parse(_ s: String?) -> Date? {
        guard let s else { return nil }
        return messageDates.withLock { _ in parseTimestamp(s) }
    }

    private static func parseTimestamp(_ s: String) -> Date? {
        withFraction.date(from: s) ?? plain.date(from: s)
    }

    static func string(_ d: Date) -> String {
        messageDates.withLock { _ in withFraction.string(from: d) }
    }
    /// A message's time where nothing around it says which day it was (a
    /// thread, unlike a conversation, has no day lines): the time alone
    /// today, the date with it on an earlier day, and the year too in an
    /// earlier year — each in the reader's own order and words.
    static func threadStyle(for d: Date, now: Date = .now, calendar: Calendar = .current) -> Date.FormatStyle {
        if calendar.isDate(d, inSameDayAs: now) { return Date.FormatStyle.dateTime.hour().minute() }
        let dated = Date.FormatStyle.dateTime.month(.abbreviated).day().hour().minute()
        return calendar.isDate(d, equalTo: now, toGranularity: .year) ? dated : dated.year()
    }
}

enum ChatService {
    enum Failure: LocalizedError {
        case notSignedIn
        case server(Int, String?)
        /// One of the workspace's data rules: a warning the person may send
        /// through (`blocked == false`), or a block.
        case dataRule(blocked: Bool, rules: [String], message: String?)
        var errorDescription: String? {
            switch self {
            case .notSignedIn: String(localized: "Sign in to talk with your team.")
            case .server(_, let message): message ?? String(localized: "That did not work. Try again.")
            case .dataRule(_, _, let message): message ?? String(localized: "That did not work. Try again.")
            }
        }
    }

    private struct Message: Decodable { let message: String? }
    private struct DataRuleAnswer: Decodable { let code: String?; let rules: [String]?; let message: String? }

    /// One call to the Worker, with this device's session.
    // MARK: The record

    /// One channel's record: its context, written out, and its decisions.
    struct ChannelRecord: Decodable {
        struct Entry: Decodable, Identifiable, Hashable {
            let id: String
            let title: String
            let recipient: String?
            let createdAt: String?
            let actionLabel: String?
            let actor: String?
            let decidedAt: String?
            let note: String?
        }
        struct Section: Decodable { let slug: String; let name: String?; let decided: [Entry]; let open: [Entry] }
        let businesses: [Section]
        let context: String?
        let contextAt: String?
        let contextNote: String?
        var section: Section? { businesses.first }
    }

    static func channelRecord(orgId: String, channel: String, locale: String, refresh: Bool = false, base: URL) async throws -> ChannelRecord {
        var q = ["orgId": orgId, "channel": channel, "locale": locale]
        if refresh { q["refresh"] = "1" }
        // Written the first time it is asked for: the model reads the channel.
        return try await call("GET", "/record", base: base, query: q, timeout: 150, as: ChannelRecord.self)
    }

    /// The same record as Markdown, to paste anywhere.
    static func channelRecordMarkdown(orgId: String, channel: String, locale: String, base: URL) async throws -> String {
        guard let token = SessionStore.sessionToken else { throw Failure.notSignedIn }
        var components = URLComponents(url: base, resolvingAgainstBaseURL: true)
        components?.path = "/record"
        components?.queryItems = [URLQueryItem(name: "orgId", value: orgId), URLQueryItem(name: "channel", value: channel), URLQueryItem(name: "locale", value: locale), URLQueryItem(name: "format", value: "md")]
        guard let url = components?.url else { throw Failure.server(0, nil) }
        var request = URLRequest(url: url)
        request.timeoutInterval = 120
        request.setValue(token, forHTTPHeaderField: "x-session-token")
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else { throw Failure.server((response as? HTTPURLResponse)?.statusCode ?? 0, nil) }
        return String(decoding: data, as: UTF8.self)
    }

    /// Where to play a card's video from, signed for the person asking.
    static func cardVideoURL(orgId: String, cardId: String, base: URL) async throws -> URL? {
        struct R: Decodable { let url: String }
        let got = try await call("POST", "/media/video", base: base, body: ["orgId": orgId, "cardId": cardId], as: R.self)
        return URL(string: got.url, relativeTo: base)?.absoluteURL
    }

    /// New addresses for files whose addresses are running out, by id.
    struct FreshFile: Decodable { let url: String; let expiresAt: Double }
    static func freshFileURLs(orgId: String, ids: [String], base: URL) async throws -> [String: FreshFile] {
        struct R: Decodable { let files: [String: FreshFile] }
        // The renewer fences its own sign-out to the account that asked.
        return try await call("POST", "/media/urls", base: base, body: ["orgId": orgId, "ids": ids], reportSessionPolicy: false, as: R.self).files
    }

    static func call<T: Decodable>(_ method: String, _ path: String, base: URL, query: [String: String] = [:], body: [String: Any]? = nil, timeout: TimeInterval = 20, reportSessionPolicy: Bool = true, as type: T.Type) async throws -> T {
        guard let token = SessionStore.sessionToken else { throw Failure.notSignedIn }
        var components = URLComponents(url: base, resolvingAgainstBaseURL: true)
        components?.path = path
        if !query.isEmpty { components?.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) } }
        guard let url = components?.url else { throw Failure.server(0, nil) }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = timeout
        request.setValue(token, forHTTPHeaderField: "x-session-token")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        }
        #if SHARE_EXTENSION
        let (data, response) = try await SessionStore.network.data(for: request)
        #else
        // An owner's change asks for a recent sign-in first (Reauth.swift).
        let (data, response) = try await Reauth.send(request)
        #endif
        guard let http = response as? HTTPURLResponse else { throw Failure.server(0, nil) }
        guard (200...299).contains(http.statusCode) else {
            #if SHARE_EXTENSION
            if http.statusCode == 401 { throw Failure.notSignedIn }
            #else
            if reportSessionPolicy { SessionPolicy.noticeIfEnded(status: http.statusCode, data: data) }
            if http.statusCode == 401 && !Reauth.isAsked(status: 401, data: data) { throw Failure.notSignedIn }
            #endif
            if http.statusCode == 409 || http.statusCode == 422, let said = try? JSONDecoder().decode(DataRuleAnswer.self, from: data),
               said.code == "dlp-warning" || said.code == "dlp-blocked" {
                throw Failure.dataRule(blocked: said.code == "dlp-blocked", rules: said.rules ?? [], message: said.message)
            }
            throw Failure.server(http.statusCode, (try? JSONDecoder().decode(Message.self, from: data))?.message)
        }
        return try JSONDecoder().decode(type, from: data)
    }

    // MARK: Reading

    static func overview(orgId: String, base: URL) async throws -> ChatOverview {
        var q = ["orgId": orgId]
        q["tz"] = TimeZone.current.identifier
        return try await call("GET", "/channels", base: base, query: q, as: ChatOverview.self)
    }

    static func businesses(orgId: String, base: URL) async throws -> [ChatBusiness] {
        struct R: Decodable { let businesses: [ChatBusiness] }
        return try await call("GET", "/businesses", base: base, query: ["orgId": orgId], as: R.self).businesses
    }

    /// Messages in this reader's language: `translations` by id, from what
    /// is kept or written now; `off` when the reader turned it off.
    /// `failed`: why the Worker left a message out ("no_provider", "quota", "provider", "unreadable").
    struct Translations: Decodable { let translations: [String: String]; let off: Bool?; let failed: [String: String]? }
    static func translate(orgId: String, channel: String, ids: [String], locale: String, base: URL) async throws -> Translations {
        try await call("POST", "/channels/translate", base: base, body: ["orgId": orgId, "channel": channel, "ids": ids, "locale": locale], timeout: 60, as: Translations.self)
    }

    /// A page of a conversation. `before` and `beforeId` are the oldest
    /// message already held, its time and its id: with both, a message
    /// sharing that millisecond is not skipped.
    static func messages(orgId: String, channel: String, before: String? = nil, beforeId: String? = nil, base: URL) async throws -> [ChatMessage] {
        struct R: Decodable { let messages: [ChatMessage] }
        var q = ["orgId": orgId, "channel": channel]
        if let before { q["before"] = before }
        if before != nil, let beforeId { q["beforeId"] = beforeId }
        return try await call("GET", "/channels/messages", base: base, query: q, as: R.self).messages
    }

    static func thread(orgId: String, channel: String, messageId: String, before: String? = nil, base: URL) async throws -> ChatThread {
        var query = ["orgId": orgId, "channel": channel, "messageId": messageId, "limit": "50"]
        if let before { query["before"] = before }
        return try await call("GET", "/channels/thread", base: base, query: query, as: ChatThread.self)
    }

    /// One authorized reply's current context, without loading intervening history.
    static func threadReference(orgId: String, channel: String, parentId: String, messageId: String, base: URL) async throws -> ChatMessage {
        let response = try await call("GET", "/channels/thread", base: base, query: ["orgId": orgId, "channel": channel, "messageId": parentId, "reference": messageId], as: ChatThreadReferenceResponse.self)
        return try response.message(channel: channel, parentId: parentId, messageId: messageId)
    }

    static func pins(orgId: String, channel: String, base: URL) async throws -> [ChatMessage] {
        struct R: Decodable { let messages: [ChatMessage] }
        return try await call("GET", "/channels/pins", base: base, query: ["orgId": orgId, "channel": channel], as: R.self).messages
    }

    static func activity(orgId: String, base: URL) async throws -> [ChatActivityItem] {
        struct R: Decodable { let items: [ChatActivityItem] }
        return try await call("GET", "/channels/activity", base: base, query: ["orgId": orgId], as: R.self).items
    }

    static func search(orgId: String, query: String, base: URL) async throws -> [ChatMessage] {
        struct R: Decodable { let messages: [ChatMessage] }
        return try await call("GET", "/channels/search", base: base, query: ["orgId": orgId, "q": query], as: R.self).messages
    }

    static func scheduled(orgId: String, base: URL) async throws -> [ChatScheduled] {
        struct R: Decodable { let scheduled: [ChatScheduled] }
        return try await call("GET", "/channels/scheduled", base: base, query: ["orgId": orgId], as: R.self).scheduled
    }

    /// What you said, newest first, where you can still read it.
    static func sent(orgId: String, base: URL) async throws -> [ChatMessage] {
        struct R: Decodable { let items: [ChatMessage] }
        return try await call("GET", "/channels/sent", base: base, query: ["orgId": orgId], as: R.self).items
    }

    static func later(orgId: String, base: URL) async throws -> [ChatSaved] {
        struct R: Decodable { let items: [ChatSaved] }
        return try await call("GET", "/channels/later", base: base, query: ["orgId": orgId], as: R.self).items
    }

    /// Links kept at the top of a conversation.
    static func bookmarks(orgId: String, channel: String, base: URL) async throws -> [ChatBookmark] {
        struct R: Decodable { let bookmarks: [ChatBookmark] }
        return try await call("GET", "/channels/bookmarks", base: base, query: ["orgId": orgId, "channel": channel], as: R.self).bookmarks
    }

    static func addBookmark(orgId: String, channel: String, url: String, title: String, base: URL) async throws -> [ChatBookmark] {
        struct R: Decodable { let bookmarks: [ChatBookmark] }
        return try await call("POST", "/channels/bookmarks", base: base, body: ["orgId": orgId, "channel": channel, "url": url, "title": title], as: R.self).bookmarks
    }

    static func removeBookmark(orgId: String, channel: String, id: String, base: URL) async throws -> [ChatBookmark] {
        struct R: Decodable { let bookmarks: [ChatBookmark] }
        return try await call("DELETE", "/channels/bookmarks", base: base, body: ["orgId": orgId, "channel": channel, "id": id], as: R.self).bookmarks
    }

    /// A conversation's canvas, and its earlier versions.
    static func canvas(orgId: String, channel: String, base: URL) async throws -> (ChatCanvas, [ChatCanvasRevision]) {
        struct R: Decodable { let canvas: ChatCanvas; let revisions: [ChatCanvasRevision]? }
        let r = try await call("GET", "/channels/canvas", base: base, query: ["orgId": orgId, "channel": channel], as: R.self)
        return (r.canvas, r.revisions ?? [])
    }

    enum CanvasSave { case saved(ChatCanvas), conflict(ChatCanvas) }

    /// Save a version made from `baseVersion`. Somebody else's newer one
    /// comes back as a conflict rather than being written over.
    static func saveCanvas(orgId: String, channel: String, body: String, baseVersion: Int, base: URL) async throws -> CanvasSave {
        struct R: Decodable { let canvas: ChatCanvas }
        do {
            return .saved(try await call("PUT", "/channels/canvas", base: base, body: ["orgId": orgId, "channel": channel, "body": body, "baseVersion": baseVersion], as: R.self).canvas)
        } catch Failure.server(409, _) {
            let (theirs, _) = try await canvas(orgId: orgId, channel: channel, base: base)
            return .conflict(theirs)
        }
    }

    /// Your AI's proposed update from the conversation; not saved.
    static func draftCanvas(orgId: String, channel: String, body: String, base: URL) async throws -> (body: String, note: String?, byModel: Bool) {
        struct R: Decodable { let body: String; let note: String?; let byModel: Bool }
        let r = try await call("POST", "/channels/canvas/draft", base: base, body: ["orgId": orgId, "channel": channel, "body": body], as: R.self)
        return (r.body, r.note, r.byModel)
    }

    /// Where this account is signed in, this device first.
    static func sessions(base: URL) async throws -> [SignedInSession] {
        struct R: Decodable { let sessions: [SignedInSession] }
        return try await call("GET", "/sessions", base: base, as: R.self).sessions
    }

    /// Sign out one other session (`ref`), or every other one.
    static func endSessions(ref: String?, base: URL) async throws -> [SignedInSession] {
        struct R: Decodable { let sessions: [SignedInSession] }
        let body: [String: Any] = ref.map { ["ref": $0] } ?? ["others": true]
        return try await call("DELETE", "/sessions", base: base, body: body, as: R.self).sessions
    }

    /// This workspace's own emoji. Another workspace's are not in it.
    static func emoji(orgId: String, base: URL) async throws -> [ChatEmoji] {
        struct R: Decodable { let emoji: [ChatEmoji] }
        return try await call("GET", "/emoji", base: base, query: ["orgId": orgId], as: R.self).emoji
    }

    /// A group DM with these people (refs, not counting you): the same
    /// people always land in the same one.
    static func startGroup(orgId: String, refs: [String], base: URL) async throws -> String {
        struct R: Decodable { let view: String }
        return try await call("POST", "/channels/groups", base: base, body: ["orgId": orgId, "refs": refs], as: R.self).view
    }

    /// A picture or a file, uploaded into a conversation before the message
    /// that carries it is sent. The bytes are the body.
    static func upload(orgId: String, channel: String, data: Data, type: String, name: String, width: Int? = nil, height: Int? = nil, base: URL, token: String) async throws -> ChatFile {
        let request = try uploadRequest(orgId: orgId, channel: channel, type: type, name: name, width: width, height: height, base: base, token: token)
        return try uploaded(await URLSession.shared.upload(for: request, from: data))
    }

    #if SHARE_EXTENSION
    // Stream the provider copy from disk within the extension's memory budget.
    static func upload(orgId: String, channel: String, file: URL, type: String, name: String,
                       width: Int? = nil, height: Int? = nil, base: URL) async throws -> ChatFile {
        guard let token = SessionStore.sessionToken else { throw Failure.notSignedIn }
        let request = try uploadRequest(orgId: orgId, channel: channel, type: type, name: name, width: width, height: height, base: base, token: token)
        return try uploaded(await SessionStore.network.upload(for: request, fromFile: file))
    }
    #endif

    private static func uploadRequest(orgId: String, channel: String, type: String, name: String, width: Int?, height: Int?, base: URL, token: String) throws -> URLRequest {
        var components = URLComponents(url: base, resolvingAgainstBaseURL: true)
        components?.path = "/channels/files"
        var q = [URLQueryItem(name: "orgId", value: orgId), URLQueryItem(name: "channel", value: channel), URLQueryItem(name: "name", value: name)]
        if let width { q.append(URLQueryItem(name: "width", value: String(width))) }
        if let height { q.append(URLQueryItem(name: "height", value: String(height))) }
        components?.queryItems = q
        guard let url = components?.url else { throw Failure.server(0, nil) }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 120
        request.setValue(token, forHTTPHeaderField: "x-session-token")
        request.setValue(type, forHTTPHeaderField: "Content-Type")
        return request
    }

    private static func uploaded(_ result: (Data, URLResponse)) throws -> ChatFile {
        let (body, response) = result
        guard let http = response as? HTTPURLResponse else { throw Failure.server(0, nil) }
        guard (200...299).contains(http.statusCode) else {
            if http.statusCode == 401 { throw Failure.notSignedIn }
            throw Failure.server(http.statusCode, (try? JSONDecoder().decode(Message.self, from: body))?.message)
        }
        struct R: Decodable { let file: ChatFile }
        return try JSONDecoder().decode(R.self, from: body).file
    }

    static func profile(orgId: String, ref: String, base: URL) async throws -> ChatProfile {
        struct R: Decodable { let member: ChatProfile }
        return try await call("GET", "/channels/member", base: base, query: ["orgId": orgId, "ref": ref], as: R.self).member
    }

    // MARK: Writing

    struct Sent: Decodable {
        let message: ChatMessage?
        let deciding: Bool?
        let scheduled: ChatScheduled?
    }

    /// A send's own id (`tmp-…`): sent again — a retry after a timeout, a
    /// second tap — the server returns the message it already has instead
    /// of posting it twice.
    static func newClientId() -> String { "tmp-" + UUID().uuidString.lowercased() }

    static func send(orgId: String, channel: String, body: String, decide: Bool = false, parentId: String? = nil, alsoChannel: Bool = false, replyTo: String? = nil, sendAt: Date? = nil, files: [String] = [], acknowledged: Bool = false, clientId: String? = nil, base: URL) async throws -> Sent {
        var b: [String: Any] = ["orgId": orgId, "channel": channel, "body": body, "decide": decide]
        // An inline reply: the message it answers. Not for one written for
        // later, which the server refuses.
        if let replyTo, sendAt == nil { b["replyTo"] = replyTo }
        // Scheduled sends are kept by the server under their own id.
        if let clientId, sendAt == nil { b["clientId"] = clientId }
        // Seen the data rule's warning, and sending anyway.
        if acknowledged { b["dlpAck"] = true }
        if let parentId {
            b["parentId"] = parentId
            // "Also send to the conversation": a thread reply read in both.
            if alsoChannel { b["alsoChannel"] = true }
        }
        if !files.isEmpty { b["files"] = files }
        if let sendAt { b["sendAt"] = ChatDates.string(sendAt) }
        return try await call("POST", "/channels/messages", base: base, body: b, as: Sent.self)
    }

    static func edit(orgId: String, channel: String, messageId: String, body: String, base: URL) async throws -> ChatMessage? {
        try await call("PUT", "/channels/messages", base: base, body: ["orgId": orgId, "channel": channel, "messageId": messageId, "body": body], as: Sent.self).message
    }

    struct Deletion: Decodable {
        let message: ChatMessage
        let parent: ChatMessage?
    }

    static func delete(orgId: String, channel: String, messageId: String, base: URL) async throws -> Deletion {
        try await call("DELETE", "/channels/messages/single", base: base,
                       body: ["orgId": orgId, "channel": channel, "messageId": messageId], as: Deletion.self)
    }

    static func react(orgId: String, channel: String, messageId: String, emoji: String, base: URL) async throws -> ChatMessage? {
        try await call("POST", "/channels/reactions", base: base, body: ["orgId": orgId, "channel": channel, "messageId": messageId, "emoji": emoji], as: Sent.self).message
    }

    static func hidePreviews(orgId: String, channel: String, messageId: String, base: URL) async throws -> ChatMessage? {
        try await call("POST", "/channels/previews", base: base, body: ["orgId": orgId, "channel": channel, "messageId": messageId, "hidden": true], as: Sent.self).message
    }

    static func pin(orgId: String, channel: String, messageId: String, pinned: Bool, base: URL) async throws -> ChatMessage? {
        try await call("POST", "/channels/pins", base: base, body: ["orgId": orgId, "channel": channel, "messageId": messageId, "pinned": pinned], as: Sent.self).message
    }

    static func decide(orgId: String, channel: String, messageId: String, base: URL) async throws {
        struct R: Decodable { let deciding: Bool? }
        _ = try await call("POST", "/channels/decide", base: base, body: ["orgId": orgId, "channel": channel, "messageId": messageId], as: R.self)
    }

    static func threads(orgId: String, base: URL) async throws -> [ChatThreadItem] {
        struct R: Decodable { let threads: [ChatThreadItem] }
        return try await call("GET", "/channels/threads", base: base, query: ["orgId": orgId], as: R.self).threads
    }

    static func markThreadRead(orgId: String, channel: String, parentId: String, at: String? = nil, base: URL) async {
        struct R: Decodable { let lastReadAt: String? }
        _ = try? await call("POST", "/channels/read", base: base, body: ["orgId": orgId, "channel": channel, "thread": parentId, "at": at].compactMapValues { $0 }, as: R.self)
    }

    /// Unread from this message on, everywhere. Returns the thread it is in,
    /// when it is a reply.
    struct Unread: Decodable { let lastReadAt: String; let thread: String? }
    static func markUnread(orgId: String, channel: String, messageId: String, base: URL) async throws -> Unread {
        try await call("POST", "/channels/unread", base: base, body: ["orgId": orgId, "channel": channel, "messageId": messageId], as: Unread.self)
    }

    static func userGroups(orgId: String, base: URL) async throws -> [ChatUserGroup] {
        struct R: Decodable { let groups: [ChatUserGroup] }
        return try await call("GET", "/channels/usergroups", base: base, query: ["orgId": orgId], as: R.self).groups
    }

    static func sidebar(orgId: String, base: URL) async throws -> ChatSidebar {
        struct R: Decodable { let sidebar: ChatSidebar }
        return try await call("GET", "/channels/sidebar", base: base, query: ["orgId": orgId], as: R.self).sidebar
    }

    static func saveSidebar(orgId: String, sidebar: ChatSidebar, base: URL) async throws -> ChatSidebar {
        struct R: Decodable { let sidebar: ChatSidebar }
        let body: [String: Any] = [
            "orgId": orgId,
            "sidebar": [
                "starred": sidebar.starred,
                "sections": sidebar.sections.map { ["id": $0.id, "name": $0.name, "views": $0.views] as [String: Any] },
                "order": sidebar.order ?? [],
            ] as [String: Any],
        ]
        return try await call("PUT", "/channels/sidebar", base: base, body: body, as: R.self).sidebar
    }

    /// A thread read up to a point: every reply no later is no longer new.
    struct ThreadRead: Decodable, Equatable { let thread: String; let lastReadAt: String }

    /// Activity items looked at: no longer new on any device. The threads
    /// the replies among them belong to come back read up to them.
    @discardableResult
    static func markActivitySeen(orgId: String, items: [String], base: URL) async -> [ThreadRead] {
        struct R: Decodable { let items: [String]?; let threads: [ThreadRead]? }
        return (try? await call("POST", "/channels/read", base: base, body: ["orgId": orgId, "channel": "activity", "items": items], as: R.self))?.threads ?? []
    }

    /// Activity's "Mark all as read": what it read, and the threads moved.
    static func markAllActivityRead(orgId: String, base: URL) async -> (items: [String], threads: [ThreadRead])? {
        struct R: Decodable { let items: [String]?; let threads: [ThreadRead]? }
        guard let r = try? await call("POST", "/channels/read", base: base, body: ["orgId": orgId, "channel": "activity"], as: R.self) else { return nil }
        return (r.items ?? [], r.threads ?? [])
    }

    /// Threads' "Mark all as read": each thread read up to its newest reply.
    static func markAllThreadsRead(orgId: String, base: URL) async -> [ThreadRead]? {
        struct R: Decodable { let threads: [ThreadRead]? }
        return (try? await call("POST", "/channels/read", base: base, body: ["orgId": orgId, "channel": "threads"], as: R.self))?.threads
    }

    static func markRead(orgId: String, channel: String, base: URL) async {
        struct R: Decodable { let lastReadAt: String? }
        _ = try? await call("POST", "/channels/read", base: base, body: ["orgId": orgId, "channel": channel], as: R.self)
    }

    static func cancelScheduled(orgId: String, id: String, base: URL) async throws {
        struct R: Decodable { let ok: Bool? }
        _ = try await call("DELETE", "/channels/scheduled", base: base, body: ["orgId": orgId, "id": id], as: R.self)
    }

    static func saveForLater(orgId: String, channel: String, messageId: String, remindAt: Date?, base: URL) async throws {
        struct R: Decodable { let id: String? }
        var b: [String: Any] = ["orgId": orgId, "channel": channel, "messageId": messageId]
        if let remindAt { b["remindAt"] = ChatDates.string(remindAt) }
        _ = try await call("POST", "/channels/later", base: base, body: b, as: R.self)
    }

    static func finishLater(orgId: String, id: String, base: URL) async throws {
        struct R: Decodable { let ok: Bool? }
        _ = try await call("DELETE", "/channels/later", base: base, body: ["orgId": orgId, "id": id], as: R.self)
    }

    static func clip(orgId: String, channel: String, items: [(channel: String, id: String)], instruction: String, base: URL) async throws -> Sent {
        try await call("POST", "/channels/clip", base: base, body: [
            "orgId": orgId, "channel": channel, "instruction": instruction,
            "items": items.map { ["channel": $0.channel, "messageId": $0.id] },
        ], as: Sent.self)
    }

    static func setPref(orgId: String, channel: String, level: String, base: URL) async throws {
        struct R: Decodable { let ok: Bool? }
        _ = try await call("PUT", "/channels/prefs", base: base, body: ["orgId": orgId, "channel": channel, "level": level], as: R.self)
    }

    /// Your agent answering for you when you are mentioned.
    struct ChatProxy: Codable, Hashable {
        var enabled: Bool
        var agentId: String?
        var useTeammate: Bool
    }

    static func proxy(orgId: String, base: URL) async throws -> ChatProxy {
        struct R: Decodable { let proxy: ChatProxy }
        return try await call("GET", "/channels/proxy", base: base, query: ["orgId": orgId], as: R.self).proxy
    }

    static func setProxy(orgId: String, enabled: Bool, useTeammate: Bool, base: URL) async throws -> ChatProxy {
        struct R: Decodable { let proxy: ChatProxy }
        return try await call("PUT", "/channels/proxy", base: base, body: ["orgId": orgId, "enabled": enabled, "useTeammate": useTeammate], as: R.self).proxy
    }

    static func setStatus(orgId: String, emoji: String?, text: String?, until: Date?, awayUntil: Date?, delegateRef: String?, base: URL) async throws {
        struct R: Decodable { let ok: Bool? }
        var b: [String: Any] = ["orgId": orgId]
        if let emoji { b["emoji"] = emoji }
        if let text { b["text"] = text }
        if let until { b["until"] = ChatDates.string(until) }
        if let awayUntil { b["awayUntil"] = ChatDates.string(awayUntil) }
        if let delegateRef { b["delegateRef"] = delegateRef }
        _ = try await call("PUT", "/channels/status", base: base, body: b, as: R.self)
    }

    /// A channel's new name; its address (the slug) stays, so links keep working.
    static func renameChannel(orgId: String, slug: String, name: String, base: URL) async throws -> [ChatBusiness] {
        struct R: Decodable { let businesses: [ChatBusiness] }
        return try await call("PUT", "/businesses", base: base, body: ["orgId": orgId, "slug": slug, "name": name], as: R.self).businesses
    }

    /// Out of a private channel: somebody inside has to add you again.
    static func leaveChannel(orgId: String, channel: String, base: URL) async throws {
        struct R: Decodable { let ok: Bool? }
        _ = try await call("DELETE", "/channels/members", base: base, body: ["orgId": orgId, "channel": channel], as: R.self)
    }

    /// Archive a channel: out of everyone's list, everything it held kept.
    static func archiveChannel(orgId: String, slug: String, base: URL) async throws -> [ChatBusiness] {
        struct R: Decodable { let archived: Int; let businesses: [ChatBusiness] }
        let r = try await call("POST", "/businesses/archive", base: base, body: ["orgId": orgId, "slugs": [slug]], as: R.self)
        guard r.archived > 0 else { throw Failure.server(400, nil) }
        return r.businesses
    }

    struct ArchivedChannel: Decodable, Identifiable, Hashable {
        let slug: String
        let name: String
        let isPrivate: Bool
        let archivedAt: String
        var id: String { slug }
        enum CodingKeys: String, CodingKey { case slug, name, isPrivate = "private", archivedAt }
    }

    /// The archived channels you may see, newest first.
    static func archivedChannels(orgId: String, base: URL) async throws -> [ArchivedChannel] {
        struct R: Decodable { let channels: [ArchivedChannel] }
        return try await call("GET", "/businesses/archived", base: base, query: ["orgId": orgId], as: R.self).channels
    }

    /// Bring an archived channel back as it was.
    static func unarchiveChannel(orgId: String, slug: String, base: URL) async throws -> [ChatBusiness] {
        struct R: Decodable { let businesses: [ChatBusiness] }
        return try await call("POST", "/businesses/unarchive", base: base, body: ["orgId": orgId, "slug": slug], as: R.self).businesses
    }

    static func createChannel(orgId: String, name: String, base: URL) async throws -> [ChatBusiness] {
        struct R: Decodable { let businesses: [ChatBusiness] }
        return try await call("POST", "/businesses", base: base, body: ["orgId": orgId, "name": name], as: R.self).businesses
    }

    static func addAutoRule(orgId: String, cardId: String, base: URL) async throws {
        struct R: Decodable { let id: String? }
        _ = try await call("POST", "/channels/auto-rules", base: base, body: ["orgId": orgId, "cardId": cardId], as: R.self)
    }

    static func remember(orgId: String, text: String, base: URL) async throws {
        struct R: Decodable {}
        _ = try await call("POST", "/memories", base: base, body: ["orgId": orgId, "text": text], as: R.self)
    }

    /// "/routine every Monday at 9 …": understood by the Worker, then made.
    static func routine(orgId: String, text: String, locale: String, base: URL) async throws -> String {
        struct Parsed: Decodable {
            let cadence: String?; let hour: Int?; let minute: Int?; let weekday: Int?; let monthday: Int?
            let instruction: String?; let schedule: String?
        }
        struct P: Decodable { let parsed: Parsed? }
        struct R: Decodable {}
        guard let parsed = try await call("POST", "/routines/parse", base: base, body: ["text": text, "locale": locale], as: P.self).parsed,
              let cadence = parsed.cadence else {
            throw Failure.server(400, String(localized: "Say when, too — e.g. every Monday at 9, or every day at 18:00."))
        }
        var b: [String: Any] = ["orgId": orgId, "kind": "report", "instruction": parsed.instruction ?? text, "cadence": cadence, "hour": parsed.hour ?? 9, "minute": parsed.minute ?? 0]
        if let w = parsed.weekday { b["weekday"] = w }
        if let d = parsed.monthday { b["monthday"] = d }
        _ = try await call("POST", "/routines", base: base, body: b, as: R.self)
        return parsed.schedule ?? ""
    }

    // MARK: Agents

    struct Agents: Decodable {
        let agents: [ChatAgent]
        let presets: [ChatAgentPreset]?
        let privateCreation: Bool?
    }
    struct AgentSaved: Decodable {
        let agent: ChatAgent?
        let agents: [ChatAgent]
    }

    /// The agents you may call here, and the presets to start one from.
    static func agents(orgId: String, locale: String? = nil, base: URL) async throws -> Agents {
        var q = ["orgId": orgId]
        if let locale { q["locale"] = locale }
        return try await call("GET", "/channels/agents", base: base, query: q, as: Agents.self)
    }

    /// A new agent, from the form.
    static func createAgent(orgId: String, name: String, handle: String, emoji: String, description: String, instructions: String, scope: String, preset: String? = nil, base: URL) async throws -> AgentSaved {
        var b: [String: Any] = [
            "orgId": orgId, "name": name, "handle": handle, "emoji": emoji,
            "description": description, "instructions": instructions, "scope": scope,
        ]
        if let preset { b["preset"] = preset }
        return try await call("POST", "/channels/agents", base: base, body: b, as: AgentSaved.self)
    }

    /// A new agent, from a .md file; the file says who it is.
    static func createAgent(fromMarkdown markdown: String, scope: String? = nil, orgId: String, base: URL) async throws -> AgentSaved {
        var b: [String: Any] = ["orgId": orgId, "markdown": markdown]
        if let scope { b["scope"] = scope }
        return try await call("POST", "/channels/agents", base: base, body: b, as: AgentSaved.self)
    }

    static func updateAgent(orgId: String, id: String, name: String, handle: String, emoji: String, description: String, instructions: String, scope: String, base: URL) async throws -> AgentSaved {
        let b: [String: Any] = [
            "orgId": orgId, "id": id, "name": name, "handle": handle, "emoji": emoji,
            "description": description, "instructions": instructions, "scope": scope,
        ]
        return try await call("PUT", "/channels/agents", base: base, body: b, as: AgentSaved.self)
    }

    /// The agents added to a channel or a group, and the ones you could add.
    struct ChannelAgents: Decodable {
        struct Placed: Decodable, Identifiable, Hashable {
            let kind: String
            let id: String?
            let handle: String?
            let name: String
            let emoji: String?
            let description: String?
            let owner: String?
            let canRemove: Bool?
            var avatarUrl: String? = nil
            var glyph: String { ChatAgent.glyph(emoji) }
        }
        struct Addable: Decodable, Identifiable, Hashable {
            let id: String
            let handle: String
            let name: String
            let emoji: String?
            let description: String?
            let scope: String?
            var avatarUrl: String? = nil
            var glyph: String { ChatAgent.glyph(emoji) }
        }
        struct Members: Decodable { let agents: [Placed] }
        let members: Members
        let addableAgents: [Addable]?
        var placed: [Placed] { members.agents.filter { $0.kind == "custom" && $0.id != nil } }
    }

    static func channelAgents(orgId: String, channel: String, base: URL) async throws -> ChannelAgents {
        try await call("GET", "/channels/details", base: base, query: ["orgId": orgId, "channel": channel], as: ChannelAgents.self)
    }

    /// An agent brought into a channel (`add`), or taken out of it.
    static func placeAgent(orgId: String, channel: String, agentId: String, add: Bool, base: URL) async throws {
        struct R: Decodable {}
        _ = try await call(add ? "POST" : "DELETE", "/channels/channel-agents", base: base, body: ["orgId": orgId, "channel": channel, "agentId": agentId], as: R.self)
    }

    /// An agent's picture, in place of its emoji: a JPEG, or nil to take it off.
    static func setAgentPicture(orgId: String, id: String, jpeg: Data?, base: URL) async throws {
        guard let token = SessionStore.sessionToken else { throw Failure.notSignedIn }
        var components = URLComponents(url: base, resolvingAgainstBaseURL: true)
        components?.path = "/channels/agents/avatar"
        components?.queryItems = [URLQueryItem(name: "orgId", value: orgId), URLQueryItem(name: "id", value: id)]
        guard let url = components?.url else { throw Failure.server(0, nil) }
        var request = URLRequest(url: url)
        request.httpMethod = jpeg == nil ? "DELETE" : "POST"
        request.timeoutInterval = 60
        request.setValue(token, forHTTPHeaderField: "x-session-token")
        let (body, response): (Data, URLResponse)
        if let jpeg {
            request.setValue("image/jpeg", forHTTPHeaderField: "Content-Type")
            (body, response) = try await URLSession.shared.upload(for: request, from: jpeg)
        } else {
            (body, response) = try await URLSession.shared.data(for: request)
        }
        guard let http = response as? HTTPURLResponse else { throw Failure.server(0, nil) }
        guard (200...299).contains(http.statusCode) else {
            if http.statusCode == 401 { throw Failure.notSignedIn }
            throw Failure.server(http.statusCode, (try? JSONDecoder().decode(Message.self, from: body))?.message)
        }
    }

    static func deleteAgent(orgId: String, id: String, base: URL) async throws -> [ChatAgent] {
        struct R: Decodable { let agents: [ChatAgent] }
        return try await call("DELETE", "/channels/agents", base: base, body: ["orgId": orgId, "id": id], as: R.self).agents
    }

    // MARK: You

    struct Me: Decodable { let name: String?; let handle: String? }

    static func me(base: URL) async throws -> Me {
        try await call("GET", "/me", base: base, as: Me.self)
    }

    static func saveIdentity(name: String?, handle: String?, base: URL) async throws -> Me {
        var b: [String: Any] = [:]
        if let name { b["name"] = name }
        if let handle { b["handle"] = handle }
        return try await call("PUT", "/me", base: base, body: b, as: Me.self)
    }
}

/// The relay's channel events, forwarded from the socket to whoever is
/// listening — the chat store — without widening the card event enum.
extension Notification.Name {
    static let chatMessageEvent = Notification.Name("honmaru.chat.message")
    static let chatInboxChanged = Notification.Name("honmaru.chat.inbox-changed")
    static let chatProgressEvent = Notification.Name("honmaru.chat.progress")
    static let chatMembersChanged = Notification.Name("honmaru.chat.members")
    /// Read on another device: `userInfo` is the event's value.
    static let chatActivityChanged = Notification.Name("honmaru.chat.activity")
    static let chatReadsChanged = Notification.Name("honmaru.chat.reads")
}
