import Combine
import SwiftUI
import UIKit

/// What an @name reaches: the AI, a person, a user group or an agent.
enum ChatMentionKind: Equatable { case ai, person, group, agent
    var color: Color {
        switch self {
        case .ai: Theme.Colors.accent
        case .person: Theme.Colors.interactive
        case .group: Color.teal
        case .agent: Color.purple
        }
    }
}

/// Every name an @ can reach in this workspace, kept current by the chat
/// store. Only a name here is drawn as a mention; an @word that names
/// nobody stays plain text, so a typo reads as one. Before the team has
/// loaded it knows nothing, and every @word is drawn as before.
final class ChatMentionDirectory {
    static let shared = ChatMentionDirectory()
    private(set) var names: [String: ChatMentionKind] = [:]
    /// The agents by folded handle: who "@hayao" is.
    private(set) var agents: [String: ChatAgent] = [:]

    static func fold(_ s: String) -> String { s.precomposedStringWithCompatibilityMapping.lowercased() }
    /// A name with its spaces taken out (a full-width one too).
    static func runTogether(_ name: String) -> String { name.filter { !$0.isWhitespace } }

    func update(members: [ChatMember], groups: [ChatUserGroup], agents: [ChatAgent]) {
        var out: [String: ChatMentionKind] = ["ai": .ai]
        for m in members {
            // Its first word, and the whole of it run together: "@MikaSato",
            // "@佐藤健二" — how "@" writes a name with a space.
            let first = m.name.split(whereSeparator: \.isWhitespace).first.map(String.init)
            for n in [m.handle, m.name, first, Self.runTogether(m.name)].compactMap({ $0 }) where !n.isEmpty { out[Self.fold(n)] = .person }
        }
        for g in groups { out[Self.fold(g.handle)] = .group }
        for a in agents { out[Self.fold(a.handle)] = .agent }
        names = out
        self.agents = Dictionary(agents.map { (Self.fold($0.handle), $0) }, uniquingKeysWith: { first, _ in first })
    }

    /// What "@token" (or "＠token", or "@tokenに") names, or nil for nobody.
    func kind(of token: String) -> ChatMentionKind? {
        var raw = token
        if raw.hasPrefix("@") || raw.hasPrefix("＠") { raw.removeFirst() }
        let want = Self.fold(raw)
        if let k = names[want] { return k }
        if want.hasSuffix("に") || want.hasSuffix("へ") { return names[String(want.dropLast())] }
        if want == "ai" { return .ai }
        // "@channel", "@all", "@everyone", "@here" — and "@allの皆さん" —
        // call everyone, drawn like a group. "@alliance" does not.
        for word in ["channel", "all", "everyone", "here"] where want.hasPrefix(word) {
            let rest = want.dropFirst(word.count)
            if let next = rest.first, next.isASCII, next.isLetter || next.isNumber || "_.-".contains(next) { continue }
            return .group
        }
        return nil
    }

    var isLoaded: Bool { names.count > 1 }

    /// The first agent a text calls, "@hayao" or "@hayaoに" — an agent's
    /// work is the agent's, never a card for a person.
    func agentCalled(in text: String) -> ChatAgent? {
        guard let regex = try? NSRegularExpression(pattern: #"[@＠]([^\s@＠,，。、!?！？:;)）」]+)"#) else { return nil }
        let ns = text as NSString
        for m in regex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            let want = Self.fold(ns.substring(with: m.range(at: 1)))
            if let a = agents[want] { return a }
            // "@hayaoに頼む": the name, then a particle, then the rest.
            for (handle, a) in agents where want.hasPrefix(handle) {
                let next = want.dropFirst(handle.count).first
                if next == "に" || next == "へ" { return a }
            }
        }
        return nil
    }
}

/// Slack's formatting, read back natively: *bold*, _italic_, ~strike~ and
/// `code` become Markdown for AttributedString; "> " quotes and "- " lists
/// stay as lines, drawn with a bar or a bullet.
enum ChatText {
    static func attributed(_ text: String) -> AttributedString {
        var md = text
        // Slack's single marks to Markdown's, without touching URLs or code.
        md = md.replacingOccurrences(of: #"(?<![\w*])\*([^*\n]+)\*(?![\w*])"#, with: "**$1**", options: .regularExpression)
        md = md.replacingOccurrences(of: #"(?<![\w_])_([^_\n]+)_(?![\w_])"#, with: "*$1*", options: .regularExpression)
        md = md.replacingOccurrences(of: #"(?<![\w~])~([^~\n]+)~(?![\w~])"#, with: "~~$1~~", options: .regularExpression)
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var out = (try? AttributedString(markdown: md, options: options)) ?? AttributedString(text)
        // @names that reach somebody, each in its kind's colour; an @word
        // that names nobody is left as it was written.
        let plain = String(out.characters)
        let directory = ChatMentionDirectory.shared
        if let regex = try? NSRegularExpression(pattern: #"[@＠][^\s@＠,，。、!?！？:;]+"#) {
            for match in regex.matches(in: plain, range: NSRange(plain.startIndex..., in: plain)) {
                guard let r = Range<AttributedString.Index>(match.range, in: out) else { continue }
                let word = String(out[r].characters)
                let kind: ChatMentionKind?
                if directory.isLoaded { kind = directory.kind(of: word) }
                else { kind = word.lowercased().hasPrefix("@ai") || word.lowercased().hasPrefix("＠ai") ? .ai : .person }
                guard let kind else { continue }
                out[r].foregroundColor = kind.color
                out[r].font = .body.weight(.semibold)
            }
        }
        return out
    }
}

/// Why a translation could not be had — enough to say what to do about it,
/// nothing the server or the provider said (#225).
enum ChatTranslateFailure: String {
    case offline, auth, rateLimit, server, provider, quota
    var label: LocalizedStringKey {
        switch self {
        case .offline: "No connection"
        case .auth: "Sign in again"
        case .rateLimit: "Too many requests"
        case .server: "Server error"
        case .provider: "Translator error"
        case .quota: "AI allowance used up"
        }
    }
    /// The failure a request that did not come back stands for.
    static func of(_ error: Error) -> ChatTranslateFailure {
        if let f = error as? ChatService.Failure {
            switch f {
            case .notSignedIn: return .auth
            case .server(let status, _):
                if status == 401 || status == 403 { return .auth }
                if status == 429 { return .rateLimit }
                return .server
            case .dataRule: return .server
            }
        }
        if error is URLError { return .offline }
        return .server
    }
    /// The reason the Worker gave for one message it left out; none for
    /// "no translator here", where no translation exists to show.
    static func of(reason: String?) -> ChatTranslateFailure? {
        guard let reason, reason != "no_provider" else { return nil }
        return reason == "quota" ? .quota : .provider
    }
}

/// Messages in another language, in the reader's: kept per message and
/// language with the words they were translated from (an edit asks again),
/// and which ones the reader turned back to the original. Kept on the
/// device too (#225), per account and workspace: a message translated this
/// morning is still shown translated after a relaunch — at once, and even
/// when the next request fails. Cleared on sign-out.
final class ChatTranslations: ObservableObject {
    static let shared = ChatTranslations(persisted: true)
    struct Kept: Codable { let from: String; let text: String; let at: Double }
    /// By "id:language".
    @Published private(set) var texts: [String: Kept] = [:]
    @Published var originals: Set<String> = []
    var off = false
    /// The reader's language, as last asked for.
    private(set) var reader = "en"
    private var asked: Set<String> = []
    /// Asked for and not back yet ("Translating…"), and asked for and not
    /// had ("Couldn't translate (why) · Try again"): by id and the words
    /// asked about.
    @Published private(set) var pending: Set<String> = []
    @Published private(set) var failed: [String: ChatTranslateFailure] = [:]
    /// Asks again for one that failed (set by the store that asks).
    var retry: ((ChatMessage) -> Void)?
    /// Whose translations these are ("login|workspace"), and where they are
    /// kept; nil keeps them in memory only (tests, before sign-in).
    private var scope: String?
    private let fileURL: URL?
    private static let maxKept = 800

    init(persisted: Bool = false) {
        if persisted, let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
            let directory = base.appendingPathComponent("Honmaru", isDirectory: true)
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            fileURL = directory.appendingPathComponent("translations.json")
        } else {
            fileURL = nil
        }
    }

    private struct Envelope: Codable { let scope: String; let texts: [String: Kept] }
    /// The account and workspace now reading: what was kept for them comes
    /// back; another's is never shown.
    func use(scope: String) {
        guard scope != self.scope else { return }
        self.scope = scope
        texts = [:]; failed = [:]; pending = []; asked = []; originals = []
        guard let fileURL, let data = try? Data(contentsOf: fileURL),
              let env = try? JSONDecoder().decode(Envelope.self, from: data), env.scope == scope else { return }
        texts = env.texts
    }
    /// Signed out: nothing of this account's stays on the phone.
    func forgetAll() {
        scope = nil
        texts = [:]; failed = [:]; pending = []; asked = []; originals = []
        off = false
        if let fileURL { try? FileManager.default.removeItem(at: fileURL) }
    }
    private func save() {
        guard let fileURL, let scope else { return }
        if texts.count > Self.maxKept {
            texts = Dictionary(uniqueKeysWithValues: texts.sorted { $0.value.at > $1.value.at }.prefix(Self.maxKept).map { ($0.key, $0.value) })
        }
        if let data = try? JSONEncoder().encode(Envelope(scope: scope, texts: texts)) { try? data.write(to: fileURL, options: .atomic) }
    }

    private static func key(_ m: ChatMessage) -> String { "\(m.id):\(m.body)" }
    /// A short fingerprint of a message's words, the same on every launch
    /// (the Worker's sourceHash) — Swift's own hash is not.
    static func wordsHash(_ text: String) -> String {
        var h: UInt32 = 0x811c9dc5
        for c in text.unicodeScalars {
            h ^= c.value
            h = h &* 0x01000193
        }
        return String(h, radix: 16)
    }
    /// Where one version of a message's translation is kept: by the message,
    /// the language and the words it was made from, so a slow answer for
    /// words since edited never takes the place of the words as they are.
    static func textKey(_ id: String, lang: String, from: String) -> String { "\(id):\(lang):\(wordsHash(from))" }
    /// The translation known for a message as it now reads, in the reader's
    /// language. (Kept before versions were, by message and language alone:
    /// still read.)
    func known(_ m: ChatMessage) -> String? {
        for k in [Self.textKey(m.id, lang: reader, from: m.body), "\(m.id):\(reader)"] {
            if let t = texts[k], t.from == m.body { return t.text }
        }
        return nil
    }
    func isPending(_ m: ChatMessage) -> Bool { !off && pending.contains(Self.key(m)) }
    /// Failed, and no translation known to show instead: a failed refresh
    /// never takes a known one away.
    func failure(_ m: ChatMessage) -> ChatTranslateFailure? {
        guard !off, known(m) == nil else { return nil }
        return failed[Self.key(m)]
    }
    func hasFailed(_ m: ChatMessage) -> Bool { failure(m) != nil }
    func asking(_ list: [ChatMessage]) { for m in list { pending.insert(Self.key(m)); failed.removeValue(forKey: Self.key(m)) } }
    /// Back: those not had are marked failed, with why, and may be asked
    /// for again. `error` for a request that did not come back at all;
    /// `reasons` for the ones the Worker left out.
    func answered(_ list: [ChatMessage], error: ChatTranslateFailure?, reasons: [String: String] = [:]) {
        for m in list {
            pending.remove(Self.key(m))
            let why = error ?? (known(m) == nil ? ChatTranslateFailure.of(reason: reasons[m.id] ?? "no_provider") : nil)
            if let why { failed[Self.key(m)] = why; asked.remove(Self.key(m)) }
        }
    }
    /// Kept as the old call read: a request that was or was not reached.
    func answered(_ list: [ChatMessage], reached: Bool) {
        answered(list, error: reached ? nil : .offline)
    }

    func store(_ id: String, from: String, text: String, lang: String? = nil) {
        texts[Self.textKey(id, lang: lang ?? reader, from: from)] = Kept(from: from, text: text, at: Date().timeIntervalSince1970)
        save()
    }
    func shown(_ m: ChatMessage) -> (text: String, translated: Bool) {
        if let t = known(m), !Self.sameWords(t, m.body), !originals.contains(m.id) { return (t, true) }
        return (m.body, false)
    }
    func hasTranslation(_ m: ChatMessage) -> Bool {
        guard let t = known(m) else { return false }
        return !Self.sameWords(t, m.body)
    }
    /// The same words, give or take case, spacing and punctuation.
    static func sameWords(_ a: String, _ b: String) -> Bool {
        func plain(_ x: String) -> String {
            String(x.precomposedStringWithCompatibilityMapping.lowercased().unicodeScalars.filter {
                !CharacterSet.punctuationCharacters.contains($0) && !CharacterSet.symbols.contains($0) && !CharacterSet.whitespacesAndNewlines.contains($0)
            })
        }
        return plain(a) == plain(b)
    }
    func toggle(_ id: String) { if originals.contains(id) { originals.remove(id) } else { originals.insert(id) } }
    private static let latinReaders: Set<String> = ["en", "es", "fr", "de", "it", "pt", "nl", "sv", "da", "no", "nb", "fi", "pl", "cs", "ro", "hu", "tr", "id", "ms", "vi", "tl", "sw"]
    /// The Worker's rule (translate.js, #220): not the reader's language,
    /// and not too short or too plain to need it — Latin letters too few to
    /// name the language ("ok thanks"), or a few characters of kanji alone.
    static func worthTranslating(_ lang: String?, reader: String, body: String) -> Bool {
        let to = String(reader.prefix(2)).lowercased()
        guard let lang, lang != to else { return false }
        if lang == "latn" {
            if latinReaders.contains(to) { return false }
            let words = body.split(whereSeparator: { $0.isWhitespace }).filter { w in
                !w.hasPrefix("http") && !w.hasPrefix("@") && w.contains(where: { $0.isLetter })
            }
            return words.count > 3
        }
        if (lang == "zh" && to == "ja") || (lang == "ja" && to == "zh") {
            let letters = body.unicodeScalars.filter { CharacterSet.letters.contains($0) }
            let hanOnly = !letters.isEmpty && letters.allSatisfy { $0.properties.isIdeographic }
            if hanOnly && letters.count <= 12 { return false }
        }
        return true
    }
    /// Requests of at most `size`, for every one of `list`: a request is
    /// bounded, the work is not.
    static func batches<T>(_ list: [T], size: Int = 60) -> [[T]] {
        stride(from: 0, to: list.count, by: size).map { Array(list[$0..<min($0 + size, list.count)]) }
    }
    /// The ones still to ask for, marked as asked: none known already, in
    /// this reader's language. Every one returned is to be asked for (in
    /// `batches`) — one marked asked and never sent would never be asked
    /// for again.
    func wanted(_ list: [ChatMessage], reader: String) -> [ChatMessage] {
        let to = String(reader.prefix(2)).lowercased()
        if to != self.reader { self.reader = to; asked = [] }
        guard !off else { return [] }
        let out = list.filter { m in
            guard m.deleted != true, Self.worthTranslating(m.lang, reader: to, body: m.body), known(m) == nil else { return false }
            return !asked.contains("\(m.id):\(m.body)")
        }
        for m in out { asked.insert("\(m.id):\(m.body)") }
        return out
    }
}

/// "Translating…" under a message while its translation is on its way:
/// the same small line the translation's note takes, so nothing moves when
/// it lands. Pulses unless motion is reduced.
struct ChatTranslatingLabel: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dim = false
    var body: some View {
        Text("Translating…").font(.caption2).foregroundStyle(Theme.Colors.textTertiary)
            .opacity(dim ? 0.35 : 1)
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 0.7).repeatForever(autoreverses: true)) { dim = true }
            }
            .accessibilityAddTraits(.updatesFrequently)
    }
}

/// Messages of yours not yet confirmed by the server (#212): on their way
/// (faded) or failed (faded, with why and Try again). A message is marked
/// sent only when the server says it has it, never because it was drawn;
/// then it fades up to full over a moment.
final class ChatSends: ObservableObject {
    static let shared = ChatSends()
    enum State: Equatable { case pending, failed(String) }
    @Published var states: [String: State] = [:]
    /// Just confirmed: drawn from faded to full once.
    @Published var landing: Set<String> = []
    var retry: ((String) -> Void)?
    var discard: ((String) -> Void)?

    func landed(_ id: String) {
        landing.insert(id)
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            self.landing.remove(id)
        }
    }
}

/// How a message of yours is drawn while it is on its way, failed, or just
/// confirmed.
struct ChatSendState: ViewModifier {
    let message: ChatMessage
    @ObservedObject private var sends = ChatSends.shared
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shown = false
    func body(content: Content) -> some View {
        let state = sends.states[message.id]
        let landing = sends.landing.contains(message.id)
        VStack(alignment: .leading, spacing: 4) {
            content
                .opacity(state != nil ? 0.5 : (landing && !shown ? 0.5 : 1))
                .onAppear {
                    guard landing else { return }
                    if reduceMotion { shown = true } else { withAnimation(.easeOut(duration: 0.26)) { shown = true } }
                }
            switch state {
            case .pending:
                Text("Sending…").font(.caption2).foregroundStyle(Theme.Colors.textTertiary).padding(.leading, 44)
            case .failed(let why):
                HStack(spacing: 12) {
                    Text("Not sent · \(why)").font(.caption2).foregroundStyle(Theme.Colors.reject).lineLimit(2)
                    Button("Try again") { sends.retry?(message.id) }.font(.caption2.weight(.semibold))
                    Button("Delete", role: .destructive) { sends.discard?(message.id) }.font(.caption2.weight(.semibold))
                }.buttonStyle(.plain).padding(.leading, 44)
            case nil:
                EmptyView()
            }
        }
        .accessibilityElement(children: .contain)
    }
}

/// A message's words, with quotes and lists as blocks.
struct ChatRichText: View {
    let text: String
    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            ForEach(Array(text.components(separatedBy: "\n").enumerated()), id: \.offset) { _, line in
                if line.hasPrefix("> ") || line == ">" {
                    HStack(spacing: 8) {
                        RoundedRectangle(cornerRadius: 2).fill(Theme.Colors.border).frame(width: 3)
                        Text(ChatText.attributed(String(line.dropFirst(2)))).foregroundStyle(Theme.Colors.textSecondary)
                    }.fixedSize(horizontal: false, vertical: true)
                } else if line.hasPrefix("- ") || line.hasPrefix("• ") {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text("•").foregroundStyle(Theme.Colors.textSecondary)
                        Text(ChatText.attributed(String(line.dropFirst(2))))
                    }
                } else if let number = ChatRichText.numbered(line) {
                    // "1. " — a numbered list keeps its numbers.
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(verbatim: "\(number.n).").foregroundStyle(Theme.Colors.textSecondary).monospacedDigit()
                        Text(ChatText.attributed(number.rest))
                    }
                } else {
                    Text(ChatText.attributed(line))
                }
            }
        }
        .font(.body)
        .foregroundStyle(Theme.Colors.textPrimary)
        .textSelection(.enabled)
    }

    /// "12. words" → (12, "words"); nil for anything else.
    static func numbered(_ line: String) -> (n: Int, rest: String)? {
        guard let dot = line.firstIndex(of: "."), dot > line.startIndex,
              let n = Int(line[line.startIndex..<dot]), n < 1000 else { return nil }
        let after = line.index(after: dot)
        guard after < line.endIndex, line[after] == " " else { return nil }
        return (n, String(line[line.index(after: after)...]))
    }
}

/// A person as a chat client draws them: their photo when they have one,
/// otherwise their initial in a rounded square. An agent the team wrote is
/// its picture, when somebody gave it one, else its emoji on a tile.
struct ChatAvatar: View {
    let name: String
    var isAI = false
    var size: CGFloat = 36
    /// Set for one of the team's agents: the face it was given.
    var agentEmoji: String? = nil
    /// Their photo — or an agent's picture — when they have one.
    var url: String? = nil
    var body: some View {
        Group {
            if !isAI, let raw = url, !raw.isEmpty, let photo = URL(string: raw) {
                AsyncImage(url: photo) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFill()
                    } else if let agentEmoji {
                        emojiTile(agentEmoji)
                    } else {
                        initial
                    }
                }
                .frame(width: size, height: size)
                .clipShape(RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
            } else if let agentEmoji {
                emojiTile(agentEmoji)
            } else if isAI {
                Image(systemName: "sparkles").font(.system(size: size * 0.42, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: size, height: size)
                    .background(LinearGradient(colors: [Color(hex: 0x7D5BE7), Color(hex: 0xFA24CE), Color(hex: 0x0091FF)], startPoint: .topLeading, endPoint: .bottomTrailing), in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
            } else {
                initial
            }
        }.accessibilityHidden(true)
    }

    private func emojiTile(_ emoji: String) -> some View {
        Text(emoji).font(.system(size: size * 0.55))
            .frame(width: size, height: size)
            .background(Theme.Colors.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: size * 0.28, style: .continuous).stroke(Theme.Colors.accent.opacity(0.35), lineWidth: 1))
    }

    private var initial: some View {
        Text(String(name.prefix(1)).uppercased()).font(.system(size: size * 0.42, weight: .bold))
            .foregroundStyle(Theme.Colors.textPrimary)
            .frame(width: size, height: size)
            .background(Theme.Colors.surfaceRaised, in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
    }
}

/// What a message needs from its workspace to be drawn: its own emoji, and
/// the API's address that a file's signed path hangs from.
struct ChatAssets {
    var emoji: [ChatEmoji] = []
    var base: URL?
    /// Each member's photo, by ref; and yours.
    var avatars: [String: String] = [:]
    var myAvatar: String?
    var myName: String?
    /// The photo to draw for a message's author.
    func avatar(of message: ChatMessage) -> String? {
        if let a = message.authorAvatar, !a.isEmpty { return a }
        if message.mine { return myAvatar }
        return message.authorRef.flatMap { avatars[$0] }
    }
    func emojiURL(_ text: String) -> URL? {
        guard text.hasPrefix(":"), text.hasSuffix(":"), text.count > 2 else { return nil }
        let name = String(text.dropFirst().dropLast())
        return emoji.first { $0.name == name }.flatMap { URL(string: $0.url) }
    }
}

private struct ChatAssetsKey: EnvironmentKey { static let defaultValue = ChatAssets() }
extension EnvironmentValues {
    var chatAssets: ChatAssets {
        get { self[ChatAssetsKey.self] }
        set { self[ChatAssetsKey.self] = newValue }
    }
}

/// An emoji as it is drawn: the character, or this workspace's picture for
/// a `:name:` it has.
struct ChatEmojiGlyph: View {
    let emoji: String
    var size: CGFloat = 16
    @Environment(\.chatAssets) private var assets
    var body: some View {
        if let url = assets.emojiURL(emoji) {
            AsyncImage(url: url) { image in image.resizable().scaledToFit() } placeholder: { Color.clear }
                .frame(width: size, height: size)
                .accessibilityLabel(Text(verbatim: emoji))
        } else {
            Text(emoji).font(.system(size: size - 1))
        }
    }
}

/// Files' addresses kept fresh: each file is kept by its id, and a minute
/// before its address runs out a new one is asked for (POST /media/urls),
/// with the others due about then.
///
/// Asking can fail — no connection, or the server down for a moment. Then
/// it is asked again, ten seconds on and twice as long each time up to a
/// minute, for as long as the files are on screen. One the server answers
/// without (not the reader's to see any more, or gone) is not asked for
/// again until a newer address for it comes with the message.
@MainActor
final class ChatMediaURLs: ObservableObject {
    static let shared = ChatMediaURLs()
    @Published private(set) var fresh: [String: ChatService.FreshFile] = [:]
    private var asked: [String: Date] = [:]
    /// Renewals that failed in a row, by file.
    private var failures: [String: Int] = [:]
    /// Files the server would not renew, by the expiry they had then.
    @Published private var refused: [String: Double] = [:]
    private var orgId: String?
    @Published private(set) var generation = UUID()
    @Published private var sessionRejected = false
    var onSessionRejected: (() -> Void)?
    private static let photoByteLimit = 64 * 1024 * 1024
    private let photos = NSCache<NSString, UIImage>()
    private var photoLoads: [String: (source: URL, task: Task<UIImage?, Never>)] = [:]
    private var memoryWarning: AnyCancellable?
    private var originals = ChatPhotoOriginals() {
        didSet {
            if originals.retainedBytes != oldValue.retainedBytes {
                photos.totalCostLimit = Self.photoByteLimit - originals.retainedBytes
            }
        }
    }

    init() {
        photos.totalCostLimit = Self.photoByteLimit
        photos.countLimit = 128
        memoryWarning = NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.originals.discardAll() }
    }

    func reset(sessionRejected: Bool = false) {
        generation = UUID()
        self.sessionRejected = sessionRejected
        photoLoads.values.forEach { $0.task.cancel() }
        photoLoads.removeAll()
        photos.removeAllObjects()
        originals.discardAll()
        asked = [:]; failures = [:]; refused = [:]; fresh = [:]; orgId = nil
    }

    func rejectSession() {
        reset(sessionRejected: true)
        onSessionRejected?()
    }

    func previewAddress(_ file: ChatFile, base: URL) -> URL? {
        if file.isPicture, expiry(file) != nil { return photoSource(file, base: base) }
        guard !file.isPicture || !isRefused(file) else { return nil }
        return address(file, base: base)
    }

    /// Reuse bytes only while the reader holds an address that still opens.
    func photoSource(_ file: ChatFile, base: URL) -> URL? {
        guard !isRefused(file), let expiry = expiry(file), expiry > Date().timeIntervalSince1970 * 1000 else { return nil }
        return address(file, base: base)
    }

    struct PhotoDownload {
        let image: UIImage
        var original: ChatPhotoOriginal? = nil
    }

    func photo(_ file: ChatFile, base: URL, fetch: @escaping (URL) async -> PhotoDownload? = ChatMediaURLs.downloadPhoto) async -> UIImage? {
        guard let source = photoSource(file, base: base) else { return nil }
        let key = file.id as NSString
        if let saved = photos.object(forKey: key) { return saved }
        let started = generation
        let loading: (source: URL, task: Task<UIImage?, Never>)
        if let pending = photoLoads[file.id] {
            loading = pending
        } else {
            let originalGeneration = originals.generation
            let task = Task<UIImage?, Never> {
                let download = await fetch(source)
                guard !Task.isCancelled, generation == started else { return nil }
                photoLoads[file.id] = nil
                let image = download?.image
                if let original = download?.original, photoSource(file, base: base) == source {
                    originals.insert(original, for: file.id, generation: originalGeneration)
                }
                if let image, let pixels = image.cgImage {
                    photos.setObject(image, forKey: key, cost: pixels.bytesPerRow * pixels.height)
                }
                return image
            }
            loading = (source, task)
            photoLoads[file.id] = loading
        }
        let image = await loading.task.value
        guard generation == started, !Task.isCancelled, let current = photoSource(file, base: base) else { return nil }
        // A newer address may have arrived while an expired one was loading.
        if image == nil, current != loading.source { return await photo(file, base: base, fetch: fetch) }
        return image
    }

    nonisolated private static func downloadPhoto(_ url: URL) async -> PhotoDownload? {
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        guard let (data, response) = try? await photoSession.data(for: request),
              let http = response as? HTTPURLResponse, http.statusCode == 200,
              let image = UIImage(data: data) else { return nil }
        return PhotoDownload(image: image, original: ChatPhotoOriginal(data: data, response: http, source: url))
    }

    func preparePhotoPreview(_ file: ChatFile, base: URL, url: URL, generation: UUID) async throws -> URL {
        func checkLease() throws {
            try Task.checkCancellation()
            guard self.generation == generation, photoSource(file, base: base) == url else {
                throw URLError(.noPermissionsToReadFile)
            }
        }

        try checkLease()
        let validator = originals.validator(for: file.id, source: url)
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        if let validator { request.setValue(validator.tag, forHTTPHeaderField: "If-None-Match") }
        do {
            let target = try await ChatPhotoPreview.prepare(
                name: file.name, request: request, session: Self.photoSession,
                validateLease: checkLease
            ) { response in
                guard let validator else { return nil }
                let original = originals.confirmed(for: file.id, validator: validator, response: response)
                if original == nil { originals.remove(file.id, matching: validator.id) }
                return original
            }
            do {
                try checkLease()
                return target
            } catch {
                ChatPreviewFile.remove(target)
                throw error
            }
        } catch {
            if let validator { originals.remove(file.id, matching: validator.id) }
            throw error
        }
    }

    nonisolated private static let photoSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpShouldSetCookies = false
        return URLSession(configuration: config)
    }()

    private func refuse(_ file: ChatFile) {
        photoLoads.removeValue(forKey: file.id)?.task.cancel()
        photos.removeObject(forKey: file.id as NSString)
        originals.remove(file.id)
        refused[file.id] = expiry(file) ?? 0
    }

    /// The best address known for a file.
    func address(_ f: ChatFile, base: URL) -> URL? {
        guard !sessionRejected else { return nil }
        if let got = fresh[f.id], got.expiresAt > (f.expiresAt ?? 0) { return URL(string: got.url, relativeTo: base)?.absoluteURL }
        return f.address(base: base)
    }

    func expiry(_ f: ChatFile) -> Double? {
        max(fresh[f.id]?.expiresAt ?? 0, f.expiresAt ?? 0).nonZero
    }

    /// Whether the server would not renew this file's address as it is now.
    func isRefused(_ f: ChatFile) -> Bool {
        guard let no = refused[f.id] else { return false }
        return (expiry(f) ?? 0) <= no
    }

    /// How long to wait after `count` renewals of a file failed in a row:
    /// ten seconds, doubling, up to a minute.
    nonisolated static func retryDelay(afterFailures count: Int) -> TimeInterval {
        min(10 * pow(2, Double(max(count, 1) - 1)), 60)
    }

    /// A new address for one file now, for a player whose address stopped
    /// opening; nil when there is none newer than the one it had (the server
    /// would not renew it, or could not be reached).
    func renewNow(_ f: ChatFile, base: URL) async -> URL? {
        guard !sessionRejected, let org = SessionStore.orgId, org == orgId,
              let token = SessionStore.sessionToken else { return nil }
        let had = expiry(f) ?? 0
        let started = generation
        asked[f.id] = Date()
        do {
            let got = try await ChatService.freshFileURLs(orgId: org, ids: [f.id], base: base)
            guard generation == started else { return nil }
            guard let one = got[f.id] else {
                if (expiry(f) ?? 0) <= had { refuse(f) }
                return nil
            }
            if one.expiresAt > (fresh[f.id]?.expiresAt ?? 0) { fresh[f.id] = one }
            return one.expiresAt > had ? address(f, base: base) : nil
        } catch ChatService.Failure.notSignedIn {
            if generation == started, SessionStore.sessionToken == token, SessionStore.orgId == org { rejectSession() }
        } catch ChatService.Failure.server(let code, _) where code == 403 || code == 404 {
            if generation == started, (expiry(f) ?? 0) <= had { refuse(f) }
        } catch {}
        return nil
    }

    /// Renews the ones due within a minute; returns how long until the next
    /// one is, or until a failed one is tried again, in seconds. Nil only
    /// when nothing on screen runs out, or the server would renew none of it.
    func renewDue(_ files: [ChatFile], base: URL) async -> TimeInterval? {
        guard !sessionRejected, let org = SessionStore.orgId, let token = SessionStore.sessionToken else { return nil }
        let now = Date().timeIntervalSince1970 * 1000
        if let previous = orgId, previous != org { reset() }
        orgId = org
        let started = generation
        let due = files.filter { f in
            guard !isRefused(f), let at = expiry(f) else { return false }
            return at - 60_000 <= now && Date().timeIntervalSince(asked[f.id] ?? .distantPast) > 10
        }
        var retry: TimeInterval?
        if !due.isEmpty {
            let previous = Dictionary(due.map { ($0.id, expiry($0) ?? 0) }, uniquingKeysWith: max)
            for f in due { asked[f.id] = Date() }
            do {
                let got = try await ChatService.freshFileURLs(orgId: org, ids: due.map(\.id), base: base)
                guard generation == started else { return nil }
                for (id, f) in got where f.expiresAt > (fresh[id]?.expiresAt ?? 0) { fresh[id] = f }
                for f in due {
                    failures[f.id] = nil
                    if got[f.id] == nil, (expiry(f) ?? 0) <= (previous[f.id] ?? 0) { refuse(f) }
                }
            } catch ChatService.Failure.notSignedIn {
                if generation == started, SessionStore.sessionToken == token, SessionStore.orgId == org { rejectSession() }
                return nil
            } catch ChatService.Failure.server(let code, _) where code == 403 || code == 404 {
                // Not this reader's workspace any more: nothing here is renewed.
                guard generation == started else { return nil }
                for f in due {
                    failures[f.id] = nil
                    if (expiry(f) ?? 0) <= (previous[f.id] ?? 0) { refuse(f) }
                }
            } catch {
                guard generation == started else { return nil }
                for f in due { failures[f.id, default: 0] += 1 }
                retry = Self.retryDelay(afterFailures: due.compactMap { failures[$0.id] }.max() ?? 1)
            }
        }
        // In steps: as one expression it is more than the compiler will check.
        let nowMs: Double = Date().timeIntervalSince1970 * 1000
        let expiries: [Double] = files.filter { !isRefused($0) }.compactMap { expiry($0) }
        let waits: [Double] = expiries.map { ($0 - 60_000 - nowMs) / 1000 }.filter { $0 > 0 }
        let next: Double? = waits.min()
        guard let retry else { return next }
        return min(next ?? retry, retry)
    }
}

private extension Double {
    var nonZero: Double? { self > 0 ? self : nil }
}

/// Renewal changes the lease, while the same photo stays drawn.
private struct ChatPhoto: View {
    let file: ChatFile
    let base: URL
    @ObservedObject var media: ChatMediaURLs
    @State private var image: UIImage?
    @State private var expired: Double?

    var body: some View {
        let expiry = media.expiry(file)
        let source = media.photoSource(file, base: base)
        Group {
            if let image, source != nil, expired != expiry {
                Image(uiImage: image).resizable().scaledToFit()
            } else {
                Rectangle().fill(Theme.Colors.surfaceRaised)
                    .aspectRatio(CGFloat(file.width ?? 4) / CGFloat(max(file.height ?? 3, 1)), contentMode: .fit)
            }
        }
        .task(id: source) {
            if media.isRefused(file) { image = nil }
            guard source != nil, image == nil else { return }
            let loaded = await media.photo(file, base: base)
            guard !Task.isCancelled else { return }
            image = loaded
        }
        .task(id: expiry) {
            guard let expiry else { return }
            let remaining = expiry / 1000 - Date().timeIntervalSince1970
            if remaining > 0 { try? await Task.sleep(for: .seconds(remaining)) }
            if !Task.isCancelled { expired = expiry }
        }
    }
}

/// The files on a message: pictures at their own shape, the rest as a row
/// with its name and size. Preview stays inside the app.
struct ChatAttachments: View {
    let files: [ChatFile]
    @State private var preview: ChatFile?
    @State private var previewGeneration: UUID?
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.chatAssets) private var assets
    @ObservedObject private var media = ChatMediaURLs.shared

    private func previewAddress(_ file: ChatFile) -> URL? {
        guard let base = assets.base, let current = files.first(where: { $0.id == file.id }) else { return nil }
        return media.previewAddress(current, base: base)
    }

    var body: some View {
        let previewURL = preview.flatMap(previewAddress)
        VStack(alignment: .leading, spacing: 6) {
            ForEach(files) { f in
                if let base = assets.base, let url = media.address(f, base: base) {
                    Button {
                        if preview == nil, previewAddress(f) != nil {
                            previewGeneration = media.generation
                            preview = f
                        }
                    } label: {
                        if f.isPicture {
                            Group {
                                if media.expiry(f) != nil {
                                    ChatPhoto(file: f, base: base, media: media)
                                } else {
                                    AsyncImage(url: url) { image in
                                        image.resizable().scaledToFit()
                                    } placeholder: {
                                        Rectangle().fill(Theme.Colors.surfaceRaised)
                                            .aspectRatio(CGFloat(f.width ?? 4) / CGFloat(max(f.height ?? 3, 1)), contentMode: .fit)
                                    }
                                }
                            }
                            .frame(maxWidth: 260, maxHeight: 260, alignment: .leading)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .accessibilityLabel(Text(verbatim: f.name))
                        } else {
                            HStack(spacing: 10) {
                                Image(systemName: f.type.hasPrefix("video/") ? "play.rectangle" : "doc").font(.system(size: 18)).foregroundStyle(Theme.Colors.textSecondary)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(verbatim: f.name).font(.subheadline.weight(.semibold)).lineLimit(1).foregroundStyle(Theme.Colors.textPrimary)
                                    Text(ByteCountFormatter.string(fromByteCount: Int64(f.size), countStyle: .file)).font(.caption).foregroundStyle(Theme.Colors.textSecondary)
                                }
                                Spacer(minLength: 0)
                                Image(systemName: "eye").foregroundStyle(Theme.Colors.textSecondary)
                            }
                            .padding(10)
                            .frame(maxWidth: 280)
                            .background(Theme.Colors.surfaceRaised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(f.isPicture && media.previewAddress(f, base: base) == nil)
                    .accessibilityLabel(Text(verbatim: f.name))
                }
            }
        }
        // Renewed while it is on screen, a minute before each runs out.
        .task(id: files.map(\.id)) {
            guard let base = assets.base else { return }
            while !Task.isCancelled {
                guard let wait = await media.renewDue(files, base: base) else { return }
                try? await Task.sleep(for: .seconds(max(wait, 5)))
            }
        }
        .onChange(of: scenePhase) { _, phase in
            // The expiry timer may have been suspended with the app.
            if phase == .active, let preview, previewAddress(preview) == nil { self.preview = nil }
        }
        .onChange(of: previewURL) { _, next in
            if next == nil { preview = nil }
        }
        .onChange(of: media.generation) { _, next in
            if previewGeneration != next { preview = nil }
        }
        .task(id: previewURL) {
            guard previewURL != nil, let file = preview, file.isPicture,
                  let current = files.first(where: { $0.id == file.id }), let expiry = media.expiry(current) else { return }
            let remaining = expiry / 1000 - Date().timeIntervalSince1970
            if remaining > 0 { try? await Task.sleep(for: .seconds(remaining)) }
            if !Task.isCancelled, let selected = preview, previewAddress(selected) == nil { preview = nil }
        }
        .sheet(item: $preview, content: previewSheet)
    }

    @ViewBuilder
    private func previewSheet(_ file: ChatFile) -> some View {
        if let generation = previewGeneration, generation == media.generation,
           let base = assets.base, let current = files.first(where: { $0.id == file.id }),
           let url = media.previewAddress(current, base: base) {
            ChatFilePreview(file: current, url: url, onExpired: {
                await media.renewNow(current, base: base)
            }, preparePhoto: photoPreparation(current, base: base, url: url, generation: generation))
        }
    }

    private func photoPreparation(_ file: ChatFile, base: URL, url: URL, generation: UUID)
        -> (@MainActor () async throws -> URL)? {
        guard file.isPicture, media.expiry(file) != nil else { return nil }
        return { try await media.preparePhotoPreview(file, base: base, url: url, generation: generation) }
    }
}

/// The reactions under a message: each emoji and how many, yours outlined.
struct ChatReactionBar: View {
    let message: ChatMessage
    let nameOf: (String) -> String
    let onToggle: (String) -> Void
    let onAdd: () -> Void
    var body: some View {
        let list = message.reactions ?? []
        if !list.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(list, id: \.emoji) { r in
                        Button { onToggle(r.emoji) } label: {
                            HStack(spacing: 4) {
                                ChatEmojiGlyph(emoji: r.emoji, size: 16)
                                Text(verbatim: "\(r.count)").font(.caption.weight(.bold)).monospacedDigit()
                                if r.status == "pending" { Image(systemName: "clock").font(.caption2) }
                                if r.status == "failed" { Image(systemName: "arrow.clockwise.circle").font(.caption2) }
                            }
                            .padding(.horizontal, 9).padding(.vertical, 4)
                            .background(r.mine ? Theme.Colors.interactive.opacity(0.14) : Theme.Colors.surfaceRaised, in: Capsule())
                            .overlay(Capsule().stroke(r.mine ? Theme.Colors.interactive : .clear, lineWidth: 1))
                            .foregroundStyle(r.mine ? Theme.Colors.interactive : Theme.Colors.textPrimary)
                        }
                        .buttonStyle(.plain)
                        .disabled(r.status == "pending")
                        // Who reacted: a long press on the phone, the pointer on an iPad.
                        .contextMenu {
                            Text(verbatim: who(r))
                            Button { onToggle(r.emoji) } label: {
                                Label(r.mine ? "Remove reaction" : "Add reaction", systemImage: r.mine ? "minus.circle" : "plus.circle")
                            }
                        }
                        .help(Text(verbatim: who(r)))
                        .accessibilityLabel(Text(verbatim: "\(r.emoji) \(r.count)"))
                        .accessibilityValue(Text(r.status == "pending" ? "Saving reaction" : r.status == "failed" ? "Reaction failed. Double tap to retry." : r.mine ? "Selected" : "Not selected"))
                        .accessibilityAddTraits(r.mine ? .isSelected : [])
                        .accessibilityHint(Text(verbatim: who(r)))
                    }
                    Button(action: onAdd) {
                        Image(systemName: "face.smiling").font(.system(size: 14)).padding(.horizontal, 9).padding(.vertical, 5)
                            .background(Theme.Colors.surfaceRaised, in: Capsule()).foregroundStyle(Theme.Colors.textSecondary)
                    }.buttonStyle(.plain).accessibilityLabel("Add reaction")
                }
            }
        }
    }

    /// "Aki, Ren and You reacted with 👍", the names in the reader's language.
    private func who(_ r: ChatReaction) -> String {
        let names = r.refs.map(nameOf)
        let shown = names.count > 12 ? Array(names.prefix(12)) + [String(localized: "\(names.count - 12) others")] : names
        let list = ListFormatter.localizedString(byJoining: shown)
        return String(localized: "\(list) reacted with \(r.emoji)")
    }
}

/// The emoji a reply is made of, most-used first.
struct ChatEmojiPicker: View {
    let onPick: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.chatAssets) private var assets
    private let sets: [(LocalizedStringKey, [String])] = [
        ("Frequently used", ["👍", "✅", "👀", "🙌", "🎉", "🙏", "❤️", "😂", "🔥", "💯", "👏", "🚀"]),
        ("Work", ["📌", "📎", "📅", "⏰", "💡", "❓", "❗", "⚠️", "🛑", "✍️", "📈", "💰", "🧾", "📦", "🤝", "🗳️"]),
        ("Feelings", ["😀", "😊", "😅", "🤔", "😮", "😢", "😬", "🙃", "😎", "🥳", "😴", "🤯"]),
        ("Answers", ["⭕", "❌", "🆗", "🆖", "👌", "👎", "🤞", "💪", "☕", "🍣", "🍺", "🌱"]),
    ]
    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if !assets.emoji.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("This workspace").font(.caption.weight(.semibold)).foregroundStyle(Theme.Colors.textSecondary)
                            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 4), count: 8), spacing: 4) {
                                ForEach(assets.emoji) { e in
                                    Button { onPick(":\(e.name):"); dismiss() } label: {
                                        AsyncImage(url: URL(string: e.url)) { image in image.resizable().scaledToFit() } placeholder: { Color.clear }
                                            .frame(width: 30, height: 30).frame(maxWidth: .infinity, minHeight: 44)
                                    }.buttonStyle(PressFeedbackStyle()).accessibilityLabel(Text(verbatim: ":\(e.name):"))
                                }
                            }
                        }
                    }
                    ForEach(Array(sets.enumerated()), id: \.offset) { _, set in
                        VStack(alignment: .leading, spacing: 8) {
                            Text(set.0).font(.caption.weight(.semibold)).foregroundStyle(Theme.Colors.textSecondary)
                            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 4), count: 8), spacing: 4) {
                                ForEach(set.1, id: \.self) { e in
                                    Button { onPick(e); dismiss() } label: {
                                        Text(e).font(.system(size: 28)).frame(maxWidth: .infinity, minHeight: 44)
                                    }.buttonStyle(PressFeedbackStyle()).accessibilityLabel(e)
                                }
                            }
                        }
                    }
                }.padding(20)
            }
            .navigationTitle("Add reaction").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(.regularMaterial)
    }
}

/// What the AI is doing, step by step, where a person waits for it.
struct ChatAISteps: View {
    let step: String
    private let steps: [(String, LocalizedStringKey)] = [("reading", "Reading the conversation"), ("routing", "Deciding who decides"), ("writing", "Writing the card")]
    var body: some View {
        let at = max(0, steps.firstIndex { $0.0 == step } ?? 0)
        HStack(alignment: .top, spacing: 10) {
            ChatAvatar(name: "AI", isAI: true, size: 28)
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(steps.enumerated()), id: \.offset) { i, s in
                    HStack(spacing: 6) {
                        if i < at { Image(systemName: "checkmark.circle.fill").foregroundStyle(Theme.Colors.approve) }
                        else if i == at { ProgressView().controlSize(.mini) }
                        else { Image(systemName: "circle").foregroundStyle(Theme.Colors.textTertiary) }
                        Text(s.1).font(.footnote.weight(i == at ? .semibold : .regular))
                            .foregroundStyle(i <= at ? Theme.Colors.textPrimary : Theme.Colors.textTertiary)
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .glassPanel(cornerRadius: 16)
        .padding(.horizontal, 16)
        .accessibilityElement(children: .combine)
        .transition(.move(edge: .bottom).combined(with: .opacity))
    }
}

/// One of the team's agents writing its answer in a thread.
struct ChatAgentTypingRow: View {
    let agent: ChatAgentFace
    var body: some View {
        HStack(spacing: 10) {
            ChatAvatar(name: agent.name, size: 28, agentEmoji: agent.glyph, url: agent.avatarUrl)
            Text("\(agent.name) is writing…").font(.footnote.weight(.semibold)).foregroundStyle(Theme.Colors.textPrimary)
            ProgressView().controlSize(.mini)
            Spacer(minLength: 0)
        }
        .padding(12)
        .glassPanel(cornerRadius: 16)
        .padding(.horizontal, 16)
        .accessibilityElement(children: .combine)
        .transition(.move(edge: .bottom).combined(with: .opacity))
    }
}

/// What is on its way, lit from left to right while it waits; still with
/// Reduce Motion.
struct ChatShimmer: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var phase: CGFloat = 0
    func body(content: Content) -> some View {
        content
            .overlay {
                if !reduceMotion {
                    GeometryReader { geo in
                        LinearGradient(colors: [.clear, .white.opacity(0.12), .clear], startPoint: .leading, endPoint: .trailing)
                            .frame(width: geo.size.width * 0.5)
                            .offset(x: -geo.size.width * 0.5 + phase * geo.size.width * 1.5)
                    }
                    .mask(content)
                    .allowsHitTesting(false)
                }
            }
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.linear(duration: 1.4).repeatForever(autoreverses: false)) { phase = 1 }
            }
    }
}

/// A grey line where words will be.
struct ChatSkeletonBar: View {
    let width: CGFloat
    var height: CGFloat = 12
    var body: some View {
        RoundedRectangle(cornerRadius: height / 2, style: .continuous)
            .fill(Theme.Colors.surfaceRaised)
            .frame(width: width, height: height)
    }
}

/// Messages on their way, in the shape of the ones coming: a face, a name,
/// a line or two of uneven length — rather than a spinner over an empty
/// conversation that reads as one with nothing in it.
struct ChatSkeletonMessages: View {
    var count = 6
    private static let lines: [[CGFloat]] = [[230, 150], [180], [250, 210, 90], [140], [220, 120], [190]]
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(0..<count, id: \.self) { i in
                HStack(alignment: .top, spacing: 10) {
                    Circle().fill(Theme.Colors.surfaceRaised).frame(width: 36, height: 36)
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            ChatSkeletonBar(width: i.isMultiple(of: 2) ? 84 : 64, height: 11)
                            ChatSkeletonBar(width: 32, height: 9)
                        }
                        ForEach(Array(Self.lines[i % Self.lines.count].enumerated()), id: \.offset) { _, w in
                            ChatSkeletonBar(width: w)
                        }
                    }
                    .padding(.top, 3)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 16).padding(.vertical, 10)
            }
        }
        .modifier(ChatShimmer())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("Loading…"))
    }
}

/// Rows of a list on their way: Home, DMs, Activity, Threads.
struct ChatSkeletonRows: View {
    var count = 7
    private static let widths: [CGFloat] = [150, 110, 180, 130, 160, 100, 140]
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(0..<count, id: \.self) { i in
                HStack(spacing: 12) {
                    RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Theme.Colors.surfaceRaised).frame(width: 36, height: 36)
                    VStack(alignment: .leading, spacing: 7) {
                        ChatSkeletonBar(width: Self.widths[i % Self.widths.count], height: 12)
                        ChatSkeletonBar(width: Self.widths[(i + 3) % Self.widths.count] + 40, height: 9)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 16).padding(.vertical, 10)
            }
        }
        .modifier(ChatShimmer())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("Loading…"))
    }
}

/// One message: who, when, the words (or a tombstone), what is under them.
struct ChatMessageRow: View {
    let message: ChatMessage
    var joined = false
    var inThread = false
    var highlighted = false
    let nameOf: (String) -> String
    let onReact: (String) -> Void
    let onAddReaction: () -> Void
    let onOpenThread: () -> Void
    let onOpenCard: (String) -> Void
    let onProfile: (String) -> Void
    /// The message an inline reply quotes, pressed: shown where it is.
    var onOpenQuote: ((String) -> Void)? = nil

    @Environment(\.chatAssets) private var assets
    @ObservedObject private var translations = ChatTranslations.shared
    /// A message that is nothing but this workspace's emoji: drawn large.
    private var onlyEmoji: [String]? {
        let parts = message.body.split(whereSeparator: \.isWhitespace).map(String.init)
        guard !parts.isEmpty, parts.count <= 6, parts.allSatisfy({ assets.emojiURL($0) != nil }) else { return nil }
        return parts
    }

    private var author: String {
        if message.isAI { return String(localized: "Your AI") }
        if message.isAgent { return message.agent?.name ?? message.authorName ?? String(localized: "Agent") }
        if message.mine { return String(localized: "You") }
        return message.authorName ?? String(localized: "a teammate")
    }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            if joined {
                Color.clear.frame(width: 36, height: 1)
            } else {
                Button { if let ref = message.authorRef, !message.mine { onProfile(ref) } } label: {
                    ChatAvatar(name: message.mine ? assets.myName ?? author : author, isAI: message.isAI, agentEmoji: message.isAgent ? (message.agent?.glyph ?? "🤖") : nil, url: message.isAgent ? message.agent?.avatarUrl : assets.avatar(of: message))
                }.buttonStyle(.plain).disabled(message.authorRef == nil || message.mine)
                    .accessibilityLabel(Text(verbatim: author))
                    .accessibilityIdentifier("chat.avatar.\(message.id)")
            }
            VStack(alignment: .leading, spacing: 4) {
                if message.pinned == true {
                    Label("Pinned", systemImage: "pin.fill").font(.caption2.weight(.semibold)).foregroundStyle(.orange)
                }
                // A thread reply sent to the conversation too: which thread
                // it answers, and pressed, that thread.
                if !inThread, message.alsoChannel == true, let quote = message.threadParent, !message.isDeleted {
                    Button(action: onOpenThread) {
                        HStack(spacing: 4) {
                            Image(systemName: "bubble.left.and.bubble.right").font(.caption2)
                            if quote.deleted {
                                Text("This message was deleted.").font(.caption.italic())
                            } else {
                                Text("Replied to a thread:").font(.caption.weight(.semibold))
                                Text(verbatim: quote.excerpt).font(.caption).lineLimit(1)
                            }
                        }
                        .foregroundStyle(Theme.Colors.textSecondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("threadReplyLine")
                }
                // An inline reply: the line it answers, above whose it is.
                if let quote = message.replyTo, !message.isDeleted {
                    ChatReplyQuoteLine(quote: quote, nameOf: nameOf) { onOpenQuote?(quote.id) }
                }
                if !joined {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(author).font(.subheadline.weight(.bold)).foregroundStyle(Theme.Colors.textPrimary)
                        if message.isAI {
                            Text("AI").font(.caption2.weight(.heavy)).padding(.horizontal, 5).padding(.vertical, 1)
                                .background(Theme.Colors.surfaceRaised, in: RoundedRectangle(cornerRadius: 4)).foregroundStyle(Theme.Colors.textSecondary)
                        }
                        if message.isAgent {
                            Text(message.onBehalfOf?.name.map { String(localized: "\($0)'s agent") } ?? String(localized: "Agent")).font(.caption2.weight(.heavy)).padding(.horizontal, 5).padding(.vertical, 1)
                                .background(Theme.Colors.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 4)).foregroundStyle(Theme.Colors.accent)
                            if let handle = message.agent?.handle, !handle.isEmpty {
                                Text(verbatim: "@\(handle)").font(.caption).foregroundStyle(Theme.Colors.textTertiary).lineLimit(1)
                            }
                        }
                        if inThread {
                            Text(message.date, format: ChatDates.threadStyle(for: message.date)).font(.caption).foregroundStyle(Theme.Colors.textTertiary)
                        } else {
                            Text(message.date, style: .time).font(.caption).foregroundStyle(Theme.Colors.textTertiary)
                        }
                    }
                }
                if message.isDeleted {
                    Text("This message was deleted.").font(.body.italic()).foregroundStyle(Theme.Colors.textTertiary)
                } else {
                    if let big = onlyEmoji {
                        HStack(spacing: 4) { ForEach(Array(big.enumerated()), id: \.offset) { _, e in ChatEmojiGlyph(emoji: e, size: 34) } }
                    } else if !message.body.isEmpty {
                        ChatRichText(text: translations.shown(message).text)
                        if translations.isPending(message) {
                            ChatTranslatingLabel()
                        } else if let why = translations.failure(message) {
                            Button { translations.retry?(message) } label: {
                                (Text("Couldn't translate · Try again") + Text(verbatim: " (") + Text(why.label) + Text(verbatim: ")"))
                                    .font(.caption2).foregroundStyle(Theme.Colors.reject)
                            }.buttonStyle(.plain)
                        } else if translations.hasTranslation(message) {
                            Button { translations.toggle(message.id) } label: {
                                Text(translations.shown(message).translated ? LocalizedStringKey("Translated · Show original") : LocalizedStringKey("Show translation"))
                                    .font(.caption2).foregroundStyle(Theme.Colors.textTertiary)
                            }.buttonStyle(.plain)
                        }
                    }
                    if let files = message.files, !files.isEmpty { ChatAttachments(files: files) }
                    if message.kind == "message", message.previewsHidden != true, let link = ChatLinkMetadata.firstLink(in: message.body) { ChatLinkPreview(url: link) }
                    if message.editedAt != nil {
                        Text("(edited)").font(.caption2).foregroundStyle(Theme.Colors.textTertiary)
                    }
                    if inThread, message.alsoChannel == true {
                        Text("Also sent to the conversation").font(.caption2).foregroundStyle(Theme.Colors.textTertiary)
                    }
                }
                if let card = message.cardId, !message.isDeleted {
                    Button { onOpenCard(card) } label: {
                        Label(message.isAI ? LocalizedStringKey("Open the decision") : LocalizedStringKey("→ Decision"), systemImage: "rectangle.stack")
                            .font(.footnote.weight(.semibold)).padding(.horizontal, 10).padding(.vertical, 6)
                            .glassCapsule(interactive: true)
                    }.buttonStyle(.plain)
                }
                ChatReactionBar(message: message, nameOf: nameOf, onToggle: onReact, onAdd: onAddReaction)
                if !inThread, let n = message.replyCount, n > 0 {
                    Button(action: onOpenThread) {
                        HStack(spacing: 6) {
                            HStack(spacing: -6) {
                                ForEach(Array((message.replyRefs ?? []).prefix(3)), id: \.self) { ref in
                                    // The AI and the team's agents answer in threads too.
                                    if ref == "ai" {
                                        ChatAvatar(name: String(localized: "Your AI"), isAI: true, size: 20)
                                    } else if ref.hasPrefix("agent:") {
                                        ChatAvatar(name: String(localized: "Agent"), size: 20, agentEmoji: "🤖")
                                    } else {
                                        ChatAvatar(name: nameOf(ref), size: 20, url: assets.avatars[ref])
                                    }
                                }
                            }
                            Text(n == 1 ? String(localized: "1 reply") : String(localized: "\(n) replies"))
                                .font(.footnote.weight(.bold)).foregroundStyle(Theme.Colors.interactive)
                            if let last = ChatDates.parse(message.lastReplyAt) {
                                TimeAgo(date: last).font(.caption).foregroundStyle(Theme.Colors.textTertiary)
                            }
                            Image(systemName: "chevron.right").font(.caption2).foregroundStyle(Theme.Colors.textTertiary)
                        }
                    }.buttonStyle(.plain)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, joined ? 2 : 8)
        .background(highlighted ? Color.orange.opacity(0.18) : (message.pinned == true ? Color.orange.opacity(0.06) : .clear))
        .contentShape(Rectangle())
    }
}

/// A day, between messages.
struct ChatDayDivider: View {
    let date: Date
    var body: some View {
        HStack {
            VStack { Divider() }
            Text(date, format: .dateTime.weekday(.wide).month().day())
                .font(.caption.weight(.semibold)).foregroundStyle(Theme.Colors.textSecondary)
                .padding(.horizontal, 10).padding(.vertical, 4)
                .glassCapsule()
            VStack { Divider() }
        }.padding(.horizontal, 16).padding(.vertical, 6)
    }
}

/// Somebody new came into the workspace: one quiet line, in your words.
struct ChatJoinedRow: View {
    let message: ChatMessage
    var body: some View {
        HStack(spacing: 10) {
            Text("👋").font(.body)
            Text(String(localized: "\(message.authorName ?? String(localized: "Someone")) joined the workspace. Say hello!"))
                .font(.subheadline).foregroundStyle(Theme.Colors.textPrimary)
            Text(message.date, style: .time).font(.caption).foregroundStyle(Theme.Colors.textTertiary)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16).padding(.vertical, 6)
        .accessibilityElement(children: .combine)
    }
}

/// Where you left off.
struct ChatNewLine: View {
    var body: some View {
        HStack(spacing: 8) {
            Rectangle().fill(Color.red).frame(height: 1)
            Text("New").font(.caption2.weight(.heavy)).foregroundStyle(.red)
        }.padding(.horizontal, 16).padding(.vertical, 4).accessibilityLabel("New messages")
    }
}

/// Whether a chat's newest line is in view, kept in `atBottom`: measured
/// from the scroll position on iOS 18 and later, and before that from a
/// `ChatBottomMarker` after the last line coming into view and leaving it.
struct ChatTracksBottom: ViewModifier {
    @Binding var atBottom: Bool

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollGeometryChange(for: Bool.self) { g in
                // The visible rect extends behind the composer. The container
                // height already excludes the insets, so using it here counted
                // the toolbar and composer as messages still below the reader.
                g.visibleRect.maxY - g.contentInsets.bottom >= g.contentSize.height - 48
            } action: { _, now in
                if atBottom != now { atBottom = now }
            }
        } else {
            content
        }
    }
}

/// The end of a chat, for scrolling to, and on iOS 17 for telling whether
/// it is in view: a lazy stack draws it only when it comes near.
struct ChatBottomMarker: View {
    @Binding var atBottom: Bool

    var body: some View {
        Color.clear.frame(height: 1)
            .onAppear { if #unavailable(iOS 18.0) { atBottom = true } }
            .onDisappear { if #unavailable(iOS 18.0) { atBottom = false } }
            .accessibilityHidden(true)
    }
}

/// Who a quote is of, in words: the AI, a person by name, or a teammate.
private func quoteAuthor(_ quote: ChatQuote, nameOf: (String) -> String) -> String {
    if quote.kind == "ai" { return String(localized: "Your AI") }
    if let name = quote.authorName, !name.isEmpty { return name }
    if let ref = quote.authorRef { return nameOf(ref) }
    return String(localized: "a teammate")
}

/// The line an inline reply shows above its author: who said what it
/// answers, and how that began. Pressed, that message — or, when it is
/// gone, only that it is.
struct ChatReplyQuoteLine: View {
    let quote: ChatQuote
    let nameOf: (String) -> String
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: 4) {
                Image(systemName: "arrowshape.turn.up.left").font(.caption2)
                if quote.deleted {
                    Text("Original message was deleted").font(.caption.italic())
                } else {
                    Text(verbatim: quoteAuthor(quote, nameOf: nameOf)).font(.caption.weight(.semibold))
                    Text(verbatim: quote.excerpt).font(.caption).lineLimit(1)
                }
            }
            .foregroundStyle(Theme.Colors.textSecondary)
        }
        .buttonStyle(.plain).disabled(quote.deleted)
        .accessibilityHint(Text("Go to the message"))
        .accessibilityIdentifier("replyQuoteLine")
    }
}

/// Over the box while a reply is being written: who it answers, how that
/// began, and a way to stop replying.
struct ChatReplyingBar: View {
    let quote: ChatQuote
    let nameOf: (String) -> String
    let onCancel: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "arrowshape.turn.up.left.fill").font(.caption).foregroundStyle(Theme.Colors.accent)
            VStack(alignment: .leading, spacing: 1) {
                Text("Replying to \(quoteAuthor(quote, nameOf: nameOf))").font(.caption.weight(.semibold))
                if quote.deleted {
                    Text("Original message was deleted").font(.caption.italic()).foregroundStyle(Theme.Colors.textSecondary)
                } else if !quote.excerpt.isEmpty {
                    Text(verbatim: quote.excerpt).font(.caption).lineLimit(1).foregroundStyle(Theme.Colors.textSecondary)
                }
            }
            Spacer(minLength: 4)
            Button(action: onCancel) {
                Image(systemName: "xmark.circle.fill").font(.system(size: 18)).foregroundStyle(Theme.Colors.textTertiary)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Cancel reply"))
        }
        .padding(.horizontal, 14).padding(.vertical, 6)
        .accessibilityIdentifier("replyingBar")
    }
}

/// Swipe a message to the left to answer it, as in Discord: the row
/// follows the finger, an arrow comes in behind it, and past the line a
/// tap of the haptics says letting go will reply. A swipe that starts up
/// or down is the conversation's scroll, not this. VoiceOver has it as
/// the row's "Reply" action.
struct ChatSwipeToReply: ViewModifier {
    let enabled: Bool
    let onReply: () -> Void
    @State private var offset: CGFloat = 0
    @State private var armed = false
    /// iOS 17: whether the drag under way is this (sideways) or a scroll.
    @State private var sideways: Bool?

    private static let line: CGFloat = 64

    func body(content: Content) -> some View {
        if enabled {
            content
                .offset(x: offset)
                .background(alignment: .trailing) {
                    Image(systemName: "arrowshape.turn.up.left.fill")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(armed ? Color.white : Theme.Colors.textSecondary)
                        .frame(width: 32, height: 32)
                        .background(armed ? Theme.Colors.accent : Theme.Colors.surfaceRaised, in: Circle())
                        .scaleEffect(armed ? 1.1 : 0.6 + 0.4 * min(1, -offset / Self.line))
                        .opacity(min(1, -offset / (Self.line * 0.5)))
                        .padding(.trailing, 14)
                        .accessibilityHidden(true)
                }
                .modifier(ChatReplyDrag(moved: moved, ended: ended, sideways: $sideways))
                .accessibilityAction(named: Text("Reply"), onReply)
        } else {
            content
        }
    }

    /// The finger has gone `dx` sideways (leftward is negative).
    private func moved(_ dx: CGFloat) {
        let pull = max(0, -dx)
        // Past the line it drags, the way a pulled list does.
        let shown = pull <= Self.line ? pull : Self.line + (pull - Self.line) * 0.3
        offset = -min(shown, Self.line * 1.6)
        let now = pull >= Self.line
        if now != armed {
            armed = now
            if now { Haptics.light() }
        }
    }

    private func ended() {
        if armed { onReply() }
        armed = false
        withAnimation(.spring(response: 0.3, dampingFraction: 0.8)) { offset = 0 }
    }
}

/// The sideways drag itself. On iOS 18 and later a UIKit pan that only
/// begins for a leftward, mostly sideways movement, so the scroll keeps
/// every vertical one; before that a SwiftUI drag that decides at its
/// first movement which of the two it is.
private struct ChatReplyDrag: ViewModifier {
    let moved: (CGFloat) -> Void
    let ended: () -> Void
    @Binding var sideways: Bool?

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.gesture(ChatReplyPan(moved: moved, ended: ended))
        } else {
            content.simultaneousGesture(
                DragGesture(minimumDistance: 16)
                    .onChanged { v in
                        if sideways == nil {
                            sideways = v.translation.width < 0 && abs(v.translation.width) > abs(v.translation.height) * 1.5
                        }
                        if sideways == true { moved(v.translation.width) }
                    }
                    .onEnded { _ in
                        if sideways == true { ended() }
                        sideways = nil
                    }
            )
        }
    }
}

@available(iOS 18.0, *)
private struct ChatReplyPan: UIGestureRecognizerRepresentable {
    let moved: (CGFloat) -> Void
    let ended: () -> Void

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.delegate = context.coordinator
        return pan
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
        switch recognizer.state {
        case .began, .changed: moved(recognizer.translation(in: recognizer.view).x)
        case .ended, .cancelled, .failed: ended()
        default: break
        }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard let pan = recognizer as? UIPanGestureRecognizer else { return false }
            let v = pan.velocity(in: pan.view)
            return v.x < 0 && abs(v.x) > abs(v.y) * 1.5
        }
    }
}
