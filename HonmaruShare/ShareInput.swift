import Foundation
import UniformTypeIdentifiers

enum ShareError: LocalizedError {
    case unsupported, size, unavailable, uncertain

    var errorDescription: String? {
        switch self {
        case .unsupported: String(localized: "Share up to 10 files or photos, or one web link.")
        case .size: String(localized: "Each file must contain data and be at most 25 MB.")
        case .unavailable: String(localized: "Couldn’t load chats. Open Honmaru and check your connection.")
        case .uncertain: String(localized: "Couldn’t confirm delivery. Check the chat before sharing again.")
        }
    }
}

struct ShareInput {
    struct File: Identifiable {
        let id: URL
        let name: String
        let type: String
        let size: Int
    }

    var files: [File] = []
    var link: URL?

    static func webLink(_ value: String) throws -> URL {
        guard let url = URL(string: value.trimmingCharacters(in: .whitespacesAndNewlines), encodingInvalidCharacters: false),
              ["https", "http"].contains(url.scheme?.lowercased()), url.host?.isEmpty == false,
              url.user == nil, url.password == nil else { throw ShareError.unsupported }
        return url
    }

    static func load(_ providers: [NSItemProvider], directory: URL) async throws -> Self {
        guard (1...10).contains(providers.count) else { throw ShareError.unsupported }
        var input = Self()
        for provider in providers {
            try Task.checkCancellation()
            let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
            if types.contains(.fileURL),
               let url = try await provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier) as? URL {
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                input.files.append(try copy(url, type: UTType(filenameExtension: url.pathExtension) ?? .data, directory: directory))
            } else if types.contains(.url),
               let url = try await provider.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL, !url.isFileURL {
                guard input.link == nil else { throw ShareError.unsupported }
                input.link = try webLink(url.absoluteString)
            } else if let type = types.first(where: { $0.conforms(to: .data) && !$0.conforms(to: .url) && !$0.conforms(to: .plainText) }) {
                let file: File = try await withCheckedThrowingContinuation { continuation in
                    provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                        continuation.resume(with: Result {
                            guard let url else { throw ShareError.unsupported }
                            return try copy(url, type: type, directory: directory)
                        })
                    }
                }
                input.files.append(file)
            } else if let text = try await provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) as? String {
                let url = try webLink(text)
                guard input.link == nil || input.link == url else { throw ShareError.unsupported }
                input.link = url
            } else { throw ShareError.unsupported }
        }
        return input
    }

    // The provider deletes its representation as soon as its callback returns.
    static func copy(_ source: URL, type: UTType, directory: URL) throws -> File {
        guard source.isFileURL else { throw ShareError.unsupported }
        var source = source
        source.removeAllCachedResourceValues()
        let values = try source.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true else { throw ShareError.unsupported }
        guard let size = values.fileSize, (1...25 * 1024 * 1024).contains(size) else { throw ShareError.size }
        let target = directory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.copyItem(at: source, to: target)
        return File(id: target, name: source.lastPathComponent,
                    type: type.preferredMIMEType ?? "application/octet-stream", size: size)
    }
}
