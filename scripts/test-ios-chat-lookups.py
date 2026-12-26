#!/usr/bin/env python3
"""Check native ChatStore lookups on macOS. Pass --baseline REV for a CPU comparison."""
import argparse
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
STORE_PATH = "TikTokForWork/Features/Chat/ChatStore.swift"


def between(source, start, end):
    start_index = source.index(start)
    return source[start_index:source.index(end, start_index)]


def swift_store(name, source):
    # Extract the list and lookup methods verbatim. The fixture supplies only state.
    methods = between(source, "    var channels:", "    func emojiURL(")
    methods += between(source, "    var people:", "    var unreadInbox:")
    methods += between(source, "    var unreadDMs:", "    func mentions(")
    return f"final class {name}: ChatFixture, ChatLookups {{\n{methods}}}\n"


fixture = r'''
protocol ChatLookups {
    func conversation(for view: String) -> ChatConversation?
    var unreadDMs: Int { get }
}

class ChatFixture {
    var members: [ChatMember] = []
    var businesses: [ChatBusiness] = []
    var groups: [ChatGroup] = []
    var agents: [ChatAgent] = []
    var activity: [String: ChatActivity] = [:]
    var prefs: [String: String] = [:]
    var reads: [String: String] = [:]
    var sidebar = ChatSidebar()

    static func member(_ index: Int, name: String? = nil) -> ChatMember {
        ChatMember(ref: "user-\(index)", name: name ?? "Member \(index)", title: nil,
                   mine: index == 0, loginHash: nil, handle: nil, status: nil, awayUntil: nil)
    }

    init(_ size: Int) {
        members = (0..<size).map { Self.member($0) }
        businesses = (0..<min(size / 2, 100)).map {
            ChatBusiness(slug: "room\($0)", name: "Room \($0)", isPrivate: $0 == 1)
        }
        groups = (0..<min(size / 10, 100)).map { index in
            ChatGroup(view: "g:\(index)", refs: (0..<4).map { "user-\((index * 17 + $0) % (size - 1) + 1)" })
        }
        groups[0] = ChatGroup(view: "g:0", refs: ["user-1", "departed", "user-0"])
        agents = try! JSONDecoder().decode([ChatAgent].self, from: Data("""
        [{"id":"new","handle":"new","name":"New agent"},{"id":"active","handle":"active","name":"Active agent"}]
        """.utf8))
        for index in stride(from: 0, to: size, by: 2) {
            record("dm:user-\(index)", at: String((index * 37) % size))
        }
        for view in ["b:room1", "dm:departed", "g:departed", "g:0", "g:1", "ag:active"] { record(view) }
        prefs["g:1"] = "mentions"
    }

    func record(_ view: String, at: String = "now", by: String? = nil) {
        activity[view] = ChatActivity(channel: view, lastAt: at, preview: "hello", lastBy: by)
    }
}

func verify(_ store: ChatFixture & ChatLookups, size: Int) {
    let privateRoom = store.conversation(for: "b:room1")
    precondition(privateRoom?.kind == .channel && privateRoom?.name == "Room 1" && privateRoom?.isPrivate == true)
    precondition(store.conversation(for: "b:room0")?.isPrivate == false)
    let person = store.conversation(for: "dm:user-1")
    precondition(person?.kind == .person && person?.name == "Member 1" && person?.member == store.members[1])
    for view in ["dm:user-0", "dm:departed", "g:departed", "b:departed", "ag:departed", "unknown", ""] {
        precondition(store.conversation(for: view) == nil, view)
    }
    let group = store.conversation(for: "g:0")
    let fallback = String(localized: "a teammate")
    precondition(group?.kind == .group && group?.refs == ["user-1", "departed", "user-0"])
    precondition(group?.name == ListFormatter.localizedString(byJoining: ["Member 1", fallback, "Member 0"]))
    precondition(store.conversation(for: "ag:new")?.agent == store.agents[0])
    precondition(store.conversation(for: "ag:active")?.kind == .agent)

    precondition(store.unreadDMs == size / 2)
    store.reads["dm:user-2"] = store.activity["dm:user-2"]?.lastAt
    store.prefs["dm:user-4"] = "none"
    store.record("dm:user-6", by: "me")
    precondition(store.unreadDMs == size / 2 - 3)
    store.prefs["dm:user-1"] = "all"
    store.record("dm:user-1")
    precondition(store.unreadDMs == size / 2 - 2)

    store.members[1] = ChatFixture.member(1, name: "Renamed")
    precondition(store.conversation(for: "dm:user-1")?.name == "Renamed")
    precondition(store.conversation(for: "g:0")?.name == ListFormatter.localizedString(byJoining: ["Renamed", fallback, "Member 0"]))
    store.groups.removeFirst()
    precondition(store.conversation(for: "g:0") == nil && store.unreadDMs == size / 2 - 3)
    store.members.removeAll()
    precondition(store.unreadDMs == 0 && store.conversation(for: "dm:user-1") == nil)
}

#if BASELINE
func medianCPU(_ work: () -> Int) -> (milliseconds: Double, result: Int) {
    let expected = work()
    let samples = (0..<7).map { _ in
        let start = clock()
        let result = work()
        let elapsed = clock() - start
        precondition(result == expected)
        return Double(elapsed) * 1000 / Double(CLOCKS_PER_SEC)
    }
    return (samples.sorted()[samples.count / 2], expected)
}

func benchmark(size: Int) -> Bool {
    let old = BaselineStore(size)
    let new = CandidateStore(size)
    let rooms = (0..<10).map { "b:room\($0)" }
    let tenRooms: (ChatLookups) -> Int = { store in
        rooms.reduce(0) { $0 + (store.conversation(for: $1)?.name.count ?? 0) }
    }
    let workloads: [(String, (ChatLookups) -> Int)] = [
        ("one room", { $0.conversation(for: "b:room1")?.name.count ?? 0 }),
        ("ten starred rooms", tenRooms),
        ("DM badge", { $0.unreadDMs }),
        // Four times the work as a slow-CPU proxy for lookup plus badge rendering.
        ("4x work proxy", { store in (0..<4).reduce(0) { total, _ in total + tenRooms(store) + store.unreadDMs } }),
    ]
    var passes = true
    for (name, work) in workloads where name != "4x work proxy" || size == 2000 {
        let before = medianCPU { work(old) }
        let after = medianCPU { work(new) }
        precondition(before.result == after.result, name)
        print("\(size) members, \(name): \(String(format: "%.3f", before.milliseconds)) ms baseline, \(String(format: "%.3f", after.milliseconds)) ms candidate")
        if size == 2000 && name != "one room" {
            passes = passes && after.milliseconds * 10 <= before.milliseconds
        }
    }
    return passes
}
#endif
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", metavar="REV", help="compare against Git revision and require a 10x large-fixture speedup")
    args = parser.parse_args()

    service = (ROOT / "TikTokForWork/Services/ChatService.swift").read_text()
    store = (ROOT / STORE_PATH).read_text()
    source = "import Foundation\n"
    source += between(service, "struct ChatGroup:", "struct ChatMessage:")
    source += between(service, "struct ChatMemberStatus:", "struct ChatMine:")
    source += between(service, "struct ChatAgent:", "/// An agent most teams want")
    source += between(service, "struct ChatSidebar:", "struct ChatThread:")
    source += between(store, "struct ChatConversation:", "/// One of the team's agents writing")
    source += fixture
    source += swift_store("CandidateStore", store)
    source += 'for size in [20, 2000] { verify(CandidateStore(size), size: size) }\nprint("Lookup and unread assertions passed at 20 and 2,000 members")\n'

    flags = []
    if args.baseline:
        old = subprocess.check_output(["git", "show", f"{args.baseline}:{STORE_PATH}"], cwd=ROOT, text=True)
        source += swift_store("BaselineStore", old)
        source += """
let passes = [20, 200, 2000].map { size in
    verify(BaselineStore(size), size: size)
    return benchmark(size: size)
}
if passes.contains(false) {
    print("Expected at least 10x lower CPU for ten starred rooms, the DM badge and the 4x work proxy at 2,000 members.")
    exit(1)
}
"""
        flags = ["-D", "BASELINE"]

    with tempfile.TemporaryDirectory(prefix="ios-chat-lookups-") as directory:
        swift = Path(directory) / "main.swift"
        binary = Path(directory) / "lookup-checks"
        swift.write_text(source)
        subprocess.run(["swiftc", "-j", "1", "-O", *flags, swift, "-o", binary], check=True)
        return subprocess.run([binary]).returncode


if __name__ == "__main__":
    raise SystemExit(main())
