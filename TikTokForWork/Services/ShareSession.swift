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
    static func clear() {
        guard let query else { return }
        SecItemDelete(query as CFDictionary)
    }

    static func publish(token: String?, org: String) {
        clear()
        guard var query, let token, !token.isEmpty, !org.isEmpty,
              SessionStore.sessionToken == token, SessionStore.orgId == org,
              let data = try? JSONEncoder().encode(Self(token: token, org: org, generation: UUID())) else { return }
        query[kSecValueData as String] = data
        query[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        SecItemAdd(query as CFDictionary, nil)
    }
    #endif
}
