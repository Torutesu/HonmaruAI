import Foundation

/// The last known feed, on disk.
///
/// The store used to live only in memory, so a cold launch showed nothing until
/// the socket connected — and on a plane, or in a basement, that is never. For a
/// product whose whole pitch is "open it and the decision is already there", an
/// empty first screen is the pitch failing.
///
/// The cache is a mirror, never a source of truth: a relay snapshot replaces it
/// wholesale. It exists to fill the second between launch and sync, and to be
/// the entire feed when there is no network at all.
@MainActor
enum CardCache {
    private static let filename = "cards.json"

    private static var fileURL: URL? {
        guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return nil
        }
        let directory = base.appendingPathComponent("Honmaru", isDirectory: true)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory.appendingPathComponent(filename)
    }

    struct Scope: Codable, Equatable {
        let orgID: String
        let accountID: String
        let login: String
        let sessionMark: String
    }

    struct Snapshot: Codable {
        let scope: Scope
        let cardsByUser: [String: [DecisionCard]]
        let awaitingDeliveryIDs: Set<String>
        let pendingDeliveries: [String: PendingCardDelivery]
    }

    static func load(scope: Scope) -> Snapshot? {
        guard let fileURL, let data = try? Data(contentsOf: fileURL) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        // Older files record only the workspace. The next relay snapshot
        // replaces them once there is an account and session to bind them to.
        guard let snapshot = try? decoder.decode(Snapshot.self, from: data),
              snapshot.scope == scope else { return nil }
        return snapshot
    }

    static func save(scope: Scope, cardsByUser: [String: [DecisionCard]], awaitingDeliveryIDs: Set<String> = [], pendingDeliveries: [String: PendingCardDelivery] = [:]) {
        guard let fileURL else { return }
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let snapshot = Snapshot(scope: scope, cardsByUser: cardsByUser, awaitingDeliveryIDs: awaitingDeliveryIDs, pendingDeliveries: pendingDeliveries)
        guard let data = try? encoder.encode(snapshot) else { return }
        try? data.write(to: fileURL, options: .atomic)
    }

    static func clear() {
        guard let fileURL else { return }
        try? FileManager.default.removeItem(at: fileURL)
    }
}
