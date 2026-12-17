import XCTest
@testable import TikTokForWork

final class NotificationReplyTests: XCTestCase {
    private let info: [String: Any] = [
        "kind": "message", "orgId": "personal:push", "channel": "dm:other",
        "messageId": "m1", "recipientRef": "c4f37f8446ae1063", "parentId": NSNull()
    ]

    func testReplyScopeAndReplay() throws {
        let reply = try XCTUnwrap(NotificationReply(info, text: " hello "))
        XCTAssertTrue(reply.matches(account: "8802"))
        XCTAssertFalse(reply.matches(account: "8801"))
        XCTAssertFalse(reply.matches(account: ""))
        XCTAssertEqual(reply.payload["body"], "hello")
        XCTAssertEqual(reply.payload["replyTo"], "m1")
        XCTAssertEqual(reply.payload["channel"], "dm:other")
        XCTAssertNil(reply.payload["parentId"])
        XCTAssertEqual(reply.clientId, NotificationReply(info, text: "hello")?.clientId)
        XCTAssertNotEqual(reply.clientId, NotificationReply(info, text: "again")?.clientId)
        var thread = info
        thread["channel"] = "b:general"
        thread["parentId"] = "root"
        let nested = try XCTUnwrap(NotificationReply(thread, text: "hello"))
        XCTAssertEqual(nested.payload["parentId"], "root")
        XCTAssertEqual(nested.payload["replyTo"], "m1")
        XCTAssertEqual(nested.payload["channel"], "b:general")
    }

    func testMalformedPushCannotBecomeChannelPost() {
        for key in ["orgId", "recipientRef", "channel", "messageId", "kind"] {
            var missing = info
            missing[key] = nil
            XCTAssertNil(NotificationReply(missing, text: "hi"))
        }
        var broken = info
        broken["parentId"] = 123
        XCTAssertNil(NotificationReply(broken, text: "hi"))
        XCTAssertNil(NotificationReply(info, text: "  \n"))
    }

    func testReplyGoesToThePushWorkspaceNotTheOpenOne() throws {
        // The reference is made from the push's workspace: the same account
        // matches a push from any workspace it was sent from, and a push that
        // names another workspace with this reference does not.
        let reply = try XCTUnwrap(NotificationReply(info, text: "hello"))
        XCTAssertEqual(reply.payload["orgId"], "personal:push")
        var moved = info
        moved["orgId"] = "other"
        let elsewhere = try XCTUnwrap(NotificationReply(moved, text: "hello"))
        XCTAssertFalse(elsewhere.matches(account: "8802"))
        XCTAssertNotEqual(elsewhere.clientId, reply.clientId)
    }

    func testFailureOpensTheConversationWithoutTheText() throws {
        var thread = info
        thread["parentId"] = "root"
        let reply = try XCTUnwrap(NotificationReply(thread, text: "secret words"))
        let target = try XCTUnwrap(PushService.MessageTarget(reply.conversation))
        XCTAssertEqual(target.orgId, "personal:push")
        XCTAssertEqual(target.channel, "dm:other")
        XCTAssertEqual(target.messageId, "m1")
        XCTAssertEqual(target.parentId, "root")
        XCTAssertFalse(reply.conversation.values.contains { ($0 as? String)?.contains("secret") == true })
        XCTAssertNil(PushService.MessageTarget(try XCTUnwrap(NotificationReply(info, text: "x")).conversation)?.parentId)
    }

    func testOnlyTransientAnswersAreRetried() {
        let receipt = Data(#"{"message":{"id":"m9"}}"#.utf8)
        XCTAssertEqual(NotificationReply.outcome(status: 201, body: receipt), .sent)
        // A success that cannot be read may still have landed; the same
        // clientId makes another try safe.
        XCTAssertEqual(NotificationReply.outcome(status: 200, body: Data("{}".utf8)), .transient)
        XCTAssertEqual(NotificationReply.outcome(status: 200, body: Data(#"{"message":{"id":""}}"#.utf8)), .transient)
        for status in [0, 408, 425, 429, 500, 502, 503] {
            XCTAssertEqual(NotificationReply.outcome(status: status, body: Data()), .transient, "\(status)")
        }
        // reply_gone, not a member, no such conversation, a data rule's
        // warning (409, needs dlpAck) or block (422): asked again, refused again.
        let gone = Data(#"{"message":"The message you are replying to is not here any more.","code":"reply_gone"}"#.utf8)
        XCTAssertEqual(NotificationReply.outcome(status: 400, body: gone), .permanent)
        let warning = Data(#"{"code":"dlp-warning","message":"Send it anyway?"}"#.utf8)
        XCTAssertEqual(NotificationReply.outcome(status: 409, body: warning), .permanent)
        for status in [401, 403, 404, 413, 422] {
            XCTAssertEqual(NotificationReply.outcome(status: status, body: Data()), .permanent, "\(status)")
        }
    }
}
