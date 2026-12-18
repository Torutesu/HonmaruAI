import XCTest
@testable import TikTokForWork

final class SessionRecoveryTests: XCTestCase {
    func testOfflineLaunchAndTemporaryServerFailuresKeepSavedLogin() {
        let retryable: [GitHubServiceError] = [
            .network(URLError(.notConnectedToInternet)),
            .network(URLError(.timedOut)),
            .api(statusCode: 403, message: "API rate limit exceeded"),
            .api(statusCode: 429, message: "Too many requests"),
            .api(statusCode: 502, message: "Bad gateway"),
            .invalidRepository
        ]
        for error in retryable { XCTAssertFalse(error.invalidatesSavedSession, "\(error)") }
    }

    func testRevokedOrMissingCredentialsRequireSignIn() {
        XCTAssertTrue(GitHubServiceError.unauthorized.invalidatesSavedSession)
        XCTAssertTrue(GitHubServiceError.missingCredentials.invalidatesSavedSession)
        XCTAssertTrue(GitHubServiceError.api(statusCode: 401, message: "Session expired").invalidatesSavedSession)
    }

    func testPermanentGitHubRestoreErrorsRequireSignIn() {
        XCTAssertTrue(GitHubServiceError.api(statusCode: 404, message: "Not Found").requiresSignInToRestore)
        XCTAssertTrue(GitHubServiceError.api(statusCode: 403, message: "Repository access forbidden").requiresSignInToRestore)
        XCTAssertTrue(GitHubServiceError.api(statusCode: 401, message: "Session expired").requiresSignInToRestore)
        XCTAssertFalse(GitHubServiceError.api(statusCode: 403, message: "API rate limit exceeded").requiresSignInToRestore)
        XCTAssertFalse(GitHubServiceError.api(statusCode: 502, message: "Bad gateway").requiresSignInToRestore)
    }

    @MainActor
    func testReadEligibilityRequiresTheCurrentWorkspacesLiveSnapshot() {
        let service = DecisionCardService()
        service.setActiveUser("alice")
        service.adoptOrganization("acme/app")
        XCTAssertFalse(service.hasLiveSnapshot(in: "acme/app"))

        service.applySnapshot([:])
        XCTAssertTrue(service.hasLiveSnapshot(in: "acme/app"))
        XCTAssertFalse(service.hasLiveSnapshot(in: "acme/other"))

        service.adoptOrganization("acme/other")
        XCTAssertFalse(service.hasLiveSnapshot(in: "acme/other"))
        service.reset()
        XCTAssertFalse(service.hasLiveSnapshot(in: "acme/app"))
    }

    func testRestoreRejectsADifferentAccountEvenWhenItsLoginMatches() {
        XCTAssertTrue(AppState.matchesSavedIdentity(login: "alice", accountID: "123", savedLogin: "alice", savedAccountID: "123"))
        XCTAssertTrue(AppState.matchesSavedIdentity(login: "alice", accountID: "123", savedLogin: "alice", savedAccountID: nil))
        XCTAssertFalse(AppState.matchesSavedIdentity(login: "alice", accountID: "456", savedLogin: "alice", savedAccountID: "123"))
        XCTAssertFalse(AppState.matchesSavedIdentity(login: "bob", accountID: "123", savedLogin: "alice", savedAccountID: "123"))
    }

    @MainActor
    func testAnEmptyRelaySnapshotRemovesCardsDeletedOnAnotherDevice() {
        let service = DecisionCardService()
        service.setActiveUser("alice")
        let card = DecisionCard(id: "deleted-elsewhere", recipientUserID: "alice", senderUserID: "bob",
                                type: .approval, title: "Old decision", summary: "", context: "",
                                status: .pending, priority: .high, createdAt: .now)
        service.applySnapshot(["alice": [card]])
        XCTAssertEqual(service.pendingCount, 1)
        service.applySnapshot([:])
        XCTAssertEqual(service.pendingCount, 0)
        XCTAssertTrue(service.cards(for: "alice").isEmpty)
    }
}
