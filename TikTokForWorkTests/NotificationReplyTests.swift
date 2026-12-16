import XCTest
@testable import TikTokForWork

final class NotificationReplyTests: XCTestCase {
    private let info: [String: Any] = [
        "kind": "message", "orgId": "personal:push", "channel": "dm:other",
        "messageId": "m1", "recipientRef": "c4f37f8446ae1063", "parentId": NSNull()
    ]

    func testReplyScopeAndReplay() throws {
        let reply = try XCTUnwrap(NotificationReply(info, text: " hello "))
        XCTAssertTrue(reply.matches(account: "8802", workspace: "personal:push"))
        XCTAssertFalse(reply.matches(account: "8801", workspace: "personal:push"))
        XCTAssertFalse(reply.matches(account: "8802", workspace: "other"))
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
}
