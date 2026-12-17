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

    func matches(account: String) -> Bool {
        // worker/src/team.js memberRef. No email or login in the push. The
        // reference is made from the push's own workspace, so a match means
        // the Worker sent it to this account as a member there. Pushes reach
        // every device of a login for all of its workspaces, so the reply
        // goes to that workspace whichever one is open in the app; the
        // Worker checks membership again on the post.
        !account.isEmpty && Self.digest(orgId + "\0" + account).prefix(16) == recipientRef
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

    /// The message's place, as a chat notification carries it: tapping a
    /// notification with this opens the conversation (PushService.MessageTarget).
    /// The reply's text stays out of it, as it stays out of every preview.
    var conversation: [AnyHashable: Any] {
        var info: [AnyHashable: Any] = ["kind": "message", "orgId": orgId, "channel": channel, "messageId": messageId]
        if let parentId { info["parentId"] = parentId }
        return info
    }

    /// What an answer to the post means for the kept draft.
    enum Outcome: Equatable {
        case sent
        /// No answer, a server error, a timeout or a rate limit, or a success
        /// that could not be read: the same clientId can safely go again.
        case transient
        /// Asked again it is refused again: the message replied to is gone,
        /// the conversation or workspace is not this account's, or a data
        /// rule wants a confirmation only the app can ask for.
        case permanent
    }

    static func outcome(status: Int, body: Data) -> Outcome {
        struct Receipt: Decodable {
            struct Message: Decodable { let id: String }
            let message: Message
        }
        switch status {
        case 200...299:
            guard let receipt = try? JSONDecoder().decode(Receipt.self, from: body),
                  !receipt.message.id.isEmpty else { return .transient }
            return .sent
        case 408, 425, 429: return .transient
        case 400...499: return .permanent
        default: return .transient
        }
    }
}
