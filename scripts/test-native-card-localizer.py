#!/usr/bin/env python3
"""Run the native Feed localizer regression on macOS without Xcode or network."""

from pathlib import Path
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
localizer = (ROOT / "TikTokForWork/Services/CardLocalizer.swift").read_text()
model = (ROOT / "TikTokForWork/Models/DecisionCard.swift").read_text()

# Count actual language checks and replace only the HTTP transport.
for original, stub in [
    ("static func language(of card: DecisionCard) -> String? {",
     "static func language(of card: DecisionCard) -> String? {\n        LanguageChecks.record(card.id)"),
    ("URLSession.shared.data(for: request)", "FixtureHTTP.data(for: request)"),
]:
    assert localizer.count(original) == 1, original
    localizer = localizer.replace(original, stub)

fixture = r'''
import Foundation

enum AppLocalization {
    static let language = Language()
    struct Language { let readerLanguageCode = "en" }
}

enum DisplayName {
    static func of(_ id: String) -> String { id }
}

@MainActor enum SessionStore {
    static var sessionToken: String? = "fixture-token"
}

enum LanguageChecks {
    private static let lock = NSLock()
    private static var ids: [String] = []

    static func record(_ id: String) {
        lock.withLock { ids.append(id) }
    }

    static func take() -> [String] {
        lock.withLock {
            let recorded = ids
            ids.removeAll()
            return recorded
        }
    }
}

@MainActor enum FixtureHTTP {
    static var paths: [String] = []
    static var statuses: [Int] = []
    static var onFirstPost: (() async -> Void)?

    static func data(for request: URLRequest) async throws -> (Data, URLResponse) {
        let url = request.url!
        let index = paths.count
        paths.append(url.path)
        precondition(request.httpMethod == "POST" && request.timeoutInterval == 30)
        precondition(request.value(forHTTPHeaderField: "x-session-token") == "fixture-token")
        let body = try JSONSerialization.jsonObject(with: request.httpBody!) as? [String: String]
        precondition(body == ["orgId": "fixture-org", "locale": "en"])
        if index == 0, let interleave = onFirstPost { await interleave() }
        let status = index < statuses.count ? statuses[index] : 200
        if status == 0 { throw URLError(.networkConnectionLost) }
        return (Data(), HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }
}

@main @MainActor struct CardLocalizerRegression {
    static func card(_ id: String, text: String = "明日の会議までに、この作業計画を確認してください。") -> DecisionCard {
        DecisionCard(id: id, recipientUserID: "reader", senderUserID: "sender", type: .approval,
                     title: text, summary: text, context: "", status: .pending, priority: .medium,
                     createdAt: Date(timeIntervalSince1970: 0))
    }

    static func request(_ cards: [DecisionCard], orgId: String = "fixture-org") async {
        await CardLocalizer.request(for: cards, language: "EN_US", orgId: orgId,
                                    base: URL(string: "https://fixture.invalid/")!)
    }

    static func expectPosts(_ ids: [String]) {
        precondition(FixtureHTTP.paths == ids.map { "/cards/\($0)/localize" },
                     "Unexpected POST order: \(FixtureHTTP.paths)")
        FixtureHTTP.paths.removeAll()
    }

    static func main() async {
        var translated = card("translated")
        translated.localized = ["en": CardTranslation(title: "Ready", summary: nil, context: nil)]
        let english = card("english", text: "Please review the schedule before the planning meeting tomorrow.")
        let unknown = card("unknown", text: ".")
        let cards = (0..<12).map { card("batch-\($0)") }

        SessionStore.sessionToken = nil
        await request(cards)
        SessionStore.sessionToken = "fixture-token"
        await request(cards, orgId: "")
        expectPosts([])
        precondition(LanguageChecks.take().isEmpty)

        FixtureHTTP.statuses = [200, 0, 429]
        await request([translated, english, cards[0], unknown, cards[0]] + Array(cards.dropFirst()))
        expectPosts(["batch-0", "batch-0", "batch-1"])

        FixtureHTTP.statuses = []
        await request(cards)
        expectPosts(Array(cards[2..<10]).map(\.id))
        await request(cards)
        expectPosts(Array(cards[10...]).map(\.id))

        let overlapping = (0..<9).map { card("overlap-\($0)") }
        FixtureHTTP.onFirstPost = {
            // Another Feed task can attempt this card while the first POST is suspended.
            await request([overlapping[7]])
        }
        await request(overlapping)
        FixtureHTTP.onFirstPost = nil
        expectPosts([overlapping[0].id, overlapping[7].id] + overlapping[1...7].map(\.id))

        _ = LanguageChecks.take()
        let capped = (0..<9).map { card("bounded-\($0)") }
        await request([translated, english, unknown] + capped)
        expectPosts(capped.prefix(8).map(\.id))
        let checked = LanguageChecks.take()
        let expected = [english.id, unknown.id] + capped.prefix(8).map(\.id)
        guard checked == expected else {
            print("Expected screening to stop after eight eligible cards. Checked: \(checked)")
            exit(1)
        }
        print("Native Feed localization regression passed.")
    }
}
'''

with tempfile.TemporaryDirectory(prefix="honmaru-card-localizer-") as directory:
    path = Path(directory)
    source = path / "main.swift"
    source.write_text(model + "\n" + localizer + "\n" + fixture)
    binary = path / "checks"
    subprocess.run(["swiftc", "-swift-version", "5", "-parse-as-library", str(source), "-o", str(binary)],
                   check=True)
    raise SystemExit(subprocess.run([binary]).returncode)
