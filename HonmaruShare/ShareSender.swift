import Foundation

/// ChatService sees only the sign-in that supplied the reviewed destinations.
/// Recheck it before every request, including after each suspended upload.
enum SessionStore {
    @TaskLocal static var reviewed: ShareSession?
    static var sessionToken: String? {
        guard let reviewed, reviewed == ShareSession.read() else { return nil }
        return reviewed.token
    }

    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    static let network: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.timeoutIntervalForResource = 120
        return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    }()
}

struct ShareSender {
    let session: ShareSession
    let base: URL

    struct Destination: Identifiable {
        let id: String
        let name: String
    }

    func destinations() async throws -> [Destination] {
        try await SessionStore.$reviewed.withValue(session) {
            let overview = try await ChatService.overview(orgId: session.org, base: base)
            let channels = try await ChatService.businesses(orgId: session.org, base: base)
            var list = channels.map { Destination(id: "b:\($0.slug)", name: "#\($0.name) · \($0.slug)") }
            for member in overview.members where !member.mine {
                list.append(Destination(id: "dm:\(member.ref)", name: "\(member.name) · \(member.handle ?? member.ref)"))
            }
            for group in overview.groups ?? [] {
                let names = group.refs.compactMap { ref in overview.members.first { $0.ref == ref }?.name }
                guard names.count == group.refs.count else { continue }
                list.append(Destination(id: group.view, name: names.joined(separator: ", ")))
            }
            return list
        }
    }

    func send(_ input: ShareInput, to destination: Destination) async throws {
        try await SessionStore.$reviewed.withValue(session) {
            var ids: [String] = []
            for file in input.files {
                try Task.checkCancellation()
                let uploaded = try await ChatService.upload(orgId: session.org, channel: destination.id, file: file.id,
                                                            type: file.type, name: file.name,
                                                            width: file.width, height: file.height, base: base)
                ids.append(uploaded.id)
            }
            try Task.checkCancellation()
            let result = try await ChatService.send(orgId: session.org, channel: destination.id,
                                                    body: input.body, files: ids,
                                                    clientId: ChatService.newClientId(), base: base)
            guard result.message != nil else { throw ShareError.uncertain }
        }
    }
}
