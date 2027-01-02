#!/usr/bin/env python3
"""Check extracted native quote refresh or benchmark synthetic live updates on macOS."""
import argparse
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--revision', help='Read Swift source at this Git revision')
parser.add_argument('--benchmark', action='store_true', help='Measure thread CPU with optimized Swift')
args = parser.parse_args()


def source(path):
    if args.revision:
        return subprocess.check_output(['git', 'show', f'{args.revision}:{path}'], cwd=root, text=True)
    return (root / path).read_text()


def between(source, start, end):
    first = source.index(start)
    return source[first:source.index(end, first)]


service = source('TikTokForWork/Services/ChatService.swift')
store = source('TikTokForWork/Features/Chat/ChatStore.swift')
models = between(service, 'struct ChatReaction:', 'struct ChatMemberStatus:')
models += 'import os\n' + between(service, 'enum ChatDates {', 'enum ChatService {')
models += between(service, 'struct ChatThreadItem:', '/// A user group:')
models += between(service, 'struct ChatThread:', '/// New servers return one reference')
if not args.benchmark:
    initializer = '    init(of m: ChatMessage) {\n'
    assert models.count(initializer) == 1
    models = models.replace(initializer, initializer + '        QuoteBuilds.count += 1\n')
models += 'enum QuoteBuilds { static var count = 0 }\n'
state = between(store, '    @Published var thread: ChatThread?', '    @Published var error:')
state += between(store, '    @Published private(set) var messages:', '    @Published private(set) var more:')
state += between(store, '    @Published private(set) var threads:', '    /// "@sales"')
state += between(store, '    @Published private(set) var activity:', '    @Published private(set) var reads:')
methods = between(store, '    private func viewKey(', '    private weak var appState')
methods += between(store, '    nonisolated static func withoutReplies(', '    /// Activity\'s')
methods += between(store, '    /// A changed or new message, wherever it shows.', '    private var inboxRefresh:')
swift = r'''
import Combine
import Darwin
import Foundation

struct ChatAgentFace: Codable, Hashable {}
struct ChatActivity { let channel: String; let lastAt: String; let preview: String; let lastBy: String? }

@MainActor enum ChatSends {
    enum State { case pending }
    struct Shared { let states: [String: State] = [:] }
    static let shared = Shared()
}

@MainActor final class ChatStore: ObservableObject {
    struct User { let id = "synthetic-user" }
    struct AppState { let currentUser: User? = User() }
    struct Held { let orgId: String; let view: String; let text: String; let parentId: String?; let user: String; var replyTo: ChatQuote? }
    struct Warning { let view: String; var replyTo: ChatQuote? }
    let appState: AppState? = AppState()
    let orgId: String? = "synthetic-org"
    let myRef: String? = nil
    var heldSends: [String: Held] = [:]
    var dataWarning: Warning?
    var messageRevision = 0
    var messageChanges: [String: (revision: Int, message: ChatMessage)] = [:]
    var reactionChanges: [String: Bool] = [:]
    var threadCache: [String: ChatThread] = [:] {
        didSet { threadCacheWrites += 1 }
    }
    var threadCacheWrites = 0
    var threadRanges: [String: Bool] = [:]
    var threadReference: ChatMessage?
    var threadReferenceFailed = false
    func applyingReactionChanges(to message: ChatMessage) -> ChatMessage { message }
    func currentMessage(_ message: ChatMessage) -> ChatMessage? { message }
    func landed(_ id: String, as message: ChatMessage) { fatalError("No held sends in this fixture") }
    func closeThread() { thread = nil }
''' + state.replace('private(set) ', '') + methods.replace('private ', '') + r'''
}

@main struct Runner {
    static func message(_ id: String, _ channel: String, _ body: String = "old words") -> ChatMessage {
        ChatMessage(id: id, channel: channel, kind: "message", body: body, mine: false, createdAt: "2026-01-01T00:00:00Z")
    }

    static func check(_ value: Bool, _ failure: String) {
        guard value else {
            print(failure)
            exit(1)
        }
    }

    @MainActor static func regressions() {
        let store = ChatStore()
        let channel = "dm:synthetic-peer", alias = "dm:member:synthetic-peer", other = "b:other"
        var original = message("source", channel)
        var row = message("quoted", channel)
        row.replyTo = ChatQuote(of: original)
        row.threadParent = row.replyTo
        var otherRow = row
        otherRow.channel = other
        store.messages = [alias: [row], other: [otherRow]]
        let cachedParent = message("root", channel)
        let key = store.viewKey(cachedParent.id)!
        let otherKey = store.viewKey("other-root")!
        store.threadCache[key] = ChatThread(parent: cachedParent, replies: [row])
        store.threadCache[otherKey] = ChatThread(parent: message("other-root", other), replies: [otherRow])
        var publishes = 0
        let subscription = store.$messages.dropFirst().sink { _ in publishes += 1 }
        store.threadCacheWrites = 0

        original.body = "edited words"
        QuoteBuilds.count = 0
        store.refreshQuotes(from: original)
        check(QuoteBuilds.count == 1, "Expected one quote across DM alias and cached thread")
        let edited = ChatQuote(of: original)
        check(store.messages[alias]?.first?.replyTo == edited, "Canonical update missed a page loaded under the DM alias")
        check(store.threadCache[key]?.replies.first?.threadParent == edited, "Edit missed a quote in a cached thread")
        check(store.messages[other] == [otherRow], "Same-ID quote changed in another conversation")
        check(store.threadCache[otherKey]?.replies == [otherRow], "Same-ID quote changed in another cached thread")
        check(Set(store.messages.keys) == [alias, other], "Refresh inserted a page for a conversation that was never loaded")
        check(publishes == 1 && store.threadCacheWrites == 1,
              "Expected one page publish and one cached-thread write, got \(publishes) and \(store.threadCacheWrites)")

        original.deleted = true
        store.refreshQuotes(from: original)
        let deleted = ChatQuote(of: original)
        check(store.messages[alias]?.first?.threadParent == deleted, "Deletion missed a thread-parent quote in history")
        check(store.threadCache[key]?.replies.first?.replyTo == deleted, "Deletion missed an inline quote in a cached thread")

        // An optimistic reply can use the requested view while the cached
        // parent's channel has the canonical spelling.
        var aliasRow = row
        aliasRow.channel = alias
        store.threadCache[key]?.replies = [row, aliasRow]
        original.channel = alias
        store.refreshQuotes(from: original)
        check(store.threadCache[key]?.replies.map(\.replyTo) == [row.replyTo, deleted], "DM alias lost the per-row channel check")

        publishes = 0
        store.threadCacheWrites = 0
        store.refreshQuotes(from: message("absent", "b:unloaded"))
        check(publishes == 0 && store.threadCacheWrites == 0, "An unloaded conversation rewrote unrelated pages or threads")
        check(store.messages["b:unloaded"] == nil, "Refresh inserted an empty page")
        withExtendedLifetime(subscription) {}
        print("Quote refresh regressions passed")
    }

    @MainActor static func benchmark() {
        for (rooms, threads) in [(1, 0), (1, 3), (5, 10), (30, 60), (100, 300)] {
            let store = ChatStore()
            for i in 0..<rooms {
                let channel = "b:room-\(i)"
                store.messages[channel] = (0..<150).map { message("message-\(i)-\($0)", channel) }
            }
            for i in 0..<threads {
                let channel = "b:room-\(i % rooms)"
                let parent = message("thread-\(i)", channel)
                store.threadCache[store.viewKey(parent.id)!] = ChatThread(
                    parent: parent, replies: (0..<50).map { message("reply-\(i)-\($0)", channel) }
                )
            }
            let arrival = message("live", "b:room-0")
            for _ in 0..<8 { store.upsert(arrival) }
            var publishes = 0
            let subscription = store.objectWillChange.sink { publishes += 1 }
            let samples = (0..<80).map { _ in
                let start = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
                store.upsert(arrival)
                return Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - start) / 1_000_000
            }.sorted()
            check(store.messages[arrival.channel]?.last?.id == arrival.id, "Live row missing after benchmark")
            print("rooms=\(rooms) cachedThreads=\(threads) publishes/event=\(Double(publishes) / 80)",
                  String(format: "thread CPU p50/p95 %.3f/%.3f ms", samples[40], samples[75]))
            withExtendedLifetime(subscription) {}
        }
    }

    @MainActor static func main() {
        if CommandLine.arguments.contains("--benchmark") { benchmark() }
        else { regressions() }
    }
}
'''

with tempfile.TemporaryDirectory(prefix='honmaru-ios-quote-refresh-') as directory:
    path = Path(directory)
    (path / 'Models.swift').write_text('import Foundation\n' + models)
    (path / 'Runner.swift').write_text(swift)
    flags = ['-O'] if args.benchmark else []
    subprocess.run(['swiftc', '-j', '1', '-swift-version', '5', *flags, str(path / 'Models.swift'),
                    str(path / 'Runner.swift'), '-o', str(path / 'runner')], check=True)
    run_args = ['--benchmark'] if args.benchmark else []
    result = subprocess.run([str(path / 'runner'), *run_args])
    raise SystemExit(result.returncode)
