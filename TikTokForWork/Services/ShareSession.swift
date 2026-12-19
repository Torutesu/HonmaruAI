import Foundation
import Security

/// One atomic snapshot. Never pair a previous account's org with a new token.
struct ShareSession: Codable, Equatable {
    let token: String
    let org: String
    let generation: UUID

    private static var query: [String: Any]? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "ShareAccessGroup") as? String,
              !group.isEmpty else { return nil }
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccessGroup as String: group,
            kSecAttrService as String: "com.honmaru.ai.sharing",
            kSecAttrAccount as String: "active"
        ]
    }

    #if SHARE_EXTENSION
    static func read() -> ShareSession? {
        guard var query else { return nil }
        query[kSecReturnData as String] = true
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data else { return nil }
        return try? JSONDecoder().decode(Self.self, from: data)
    }
    #else
    /// Changed by every publish and clear, so a token still being made for
    /// an earlier sign-in or workspace is dropped when it arrives.
    private static var latest = UUID()

    private struct Made: Decodable { let token: String }

    static func clear() {
        latest = UUID()
        guard let query else { return }
        SecItemDelete(query as CFDictionary)
    }

    /// The extension never holds this session's own token (#1233). It gets
    /// one the server accepts only for listing where to share, uploading a
    /// file and posting the message (worker/src/requestContext.js), which
    /// ends with this session.
    static func publish(token: String?, org: String, base: URL?) {
        clear()
        let attempt = latest
        guard let token, !token.isEmpty, !org.isEmpty, let base,
              SessionStore.sessionToken == token, SessionStore.orgId == org else { return }
        Task { @MainActor in
            guard let made = try? await ChatService.call("POST", "/sessions/share-token", base: base, reportSessionPolicy: false, as: Made.self),
                  !made.token.isEmpty, Self.latest == attempt,
                  SessionStore.sessionToken == token, SessionStore.orgId == org,
                  var query = Self.query,
                  let data = try? JSONEncoder().encode(Self(token: made.token, org: org, generation: UUID())) else { return }
            query[kSecValueData as String] = data
            query[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            SecItemAdd(query as CFDictionary, nil)
        }
    }
    #endif
}
