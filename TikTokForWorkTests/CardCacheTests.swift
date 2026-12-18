import XCTest
@testable import TikTokForWork

/// Isolation per method, for the reason given in OutboxTests.
final class CardCacheTests: XCTestCase {
    private let scope = CardCache.Scope(orgID: "acme/app", accountID: "account-a", login: "alice", sessionMark: "session-a")

    @MainActor
    private func clean() {
        CardCache.clear()
        addTeardownBlock { @MainActor in CardCache.clear() }
    }

    private func card(_ id: String) -> DecisionCard {
        DecisionCard(
            id: id,
            recipientUserID: "alice",
            senderUserID: "bob",
            type: .approval,
            title: "Approve the budget",
            summary: "Q3 marketing spend",
            context: "Deadline: Friday",
            status: .pending,
            priority: .high,
            createdAt: Date(timeIntervalSince1970: 1_760_000_000)
        )
    }

    @MainActor
    func testARoundTripKeepsTheFeed() {
        clean()
        CardCache.save(scope: scope, cardsByUser: ["alice": [card("c-1"), card("c-2")]])

        let loaded = CardCache.load(scope: scope)?.cardsByUser
        XCTAssertEqual(loaded?["alice"]?.count, 2)
        XCTAssertEqual(loaded?["alice"]?.first?.title, "Approve the budget")
        // Dates round-trip through ISO 8601 on both sides. A mismatch here shows
        // up as a feed sorted into nonsense, not as an error.
        XCTAssertEqual(loaded?["alice"]?.first?.createdAt, Date(timeIntervalSince1970: 1_760_000_000))
    }

    @MainActor
    func testAnotherOrganizationsCacheIsNotOurs() {
        clean()
        CardCache.save(scope: scope, cardsByUser: ["alice": [card("c-1")]])

        // Switching repositories switches organizations. Showing the previous
        // one's decisions would be showing another team's work.
        XCTAssertNil(CardCache.load(scope: .init(orgID: "other/repo", accountID: scope.accountID, login: scope.login, sessionMark: scope.sessionMark)))
    }

    @MainActor
    func testAnotherAccountOrSignInCannotRestoreTheSameWorkspaceCache() {
        clean()
        CardCache.save(scope: scope, cardsByUser: ["alice": [card("c-1")]])

        XCTAssertNotNil(CardCache.load(scope: scope))
        XCTAssertNil(CardCache.load(scope: .init(orgID: scope.orgID, accountID: "account-b", login: scope.login, sessionMark: scope.sessionMark)))
        XCTAssertNil(CardCache.load(scope: .init(orgID: scope.orgID, accountID: scope.accountID, login: scope.login, sessionMark: "session-b")))
    }

    @MainActor
    func testNoCacheIsAnEmptyFeed() {
        clean()
        XCTAssertNil(CardCache.load(scope: scope))
    }

    @MainActor
    func testClearingLeavesNothingBehind() {
        clean()
        CardCache.save(scope: scope, cardsByUser: ["alice": [card("c-1")]])
        CardCache.clear()
        // Sign-out clears this. A cache that survived would show the next person
        // on the device the previous account's decisions.
        XCTAssertNil(CardCache.load(scope: scope))
    }
}
