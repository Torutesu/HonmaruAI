import CryptoKit
import Foundation

/// An inline reply quotes the exact message. Only a thread notification
/// carries a parent. The Worker checks both against the resolved conversation.
struct NotificationReply: Codable {
    let orgId: String
    let channel: String
    let messageId: String
    let parentId: String?
    let recipientRef: String
    let body: String

    init?(_ info: [AnyHashable: Any], text: String) {
        func field(_ name: String) -> String? {
            guard let value = info[name] as? String,
                  !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            return value
        }
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty, info["kind"] as? String == "message",
              let orgId = field("orgId"), let channel = field("channel"),
              let messageId = field("messageId"), let recipientRef = field("recipientRef"),
              info["parentId"] == nil || info["parentId"] is NSNull || field("parentId") != nil else { return nil }
        self.orgId = orgId
        self.channel = channel
        self.messageId = messageId
        self.parentId = field("parentId")
        self.recipientRef = recipientRef
        self.body = body
    }

    private static func digest(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    func matches(account: String, workspace: String) -> Bool {
        // worker/src/team.js memberRef. No email or login in the push.
        !account.isEmpty && workspace == orgId &&
            Self.digest(orgId + "\0" + account).prefix(16) == recipientRef
    }

    var clientId: String {
        // The same action replayed after termination or a lost response must
        // use the same Worker idempotency key, including on manual retry.
        "tmp-push-" + Self.digest([recipientRef, orgId, channel, messageId, parentId ?? "", body].joined(separator: "\0"))
    }

    var payload: [String: String] {
        var fields = ["orgId": orgId, "channel": channel, "replyTo": messageId, "body": body, "clientId": clientId]
        fields["parentId"] = parentId
        return fields
    }
}
