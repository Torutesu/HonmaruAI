import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

enum ShareError: LocalizedError {
    case unsupported, size, length, unavailable, uncertain

    var errorDescription: String? {
        switch self {
        case .unsupported: String(localized: "Share up to 10 files or photos, one web link, or text.")
        case .size: String(localized: "Each file must contain data and be at most 25 MB.")
        case .length: String(localized: "Text can be at most 4,000 characters.")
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
        /// Set for a photo made ready here, which no longer carries the
        /// original's location or other metadata.
        var width: Int? = nil
        var height: Int? = nil
    }

    var files: [File] = []
    var link: URL?
    var text: String?

    /// What goes in the message: the shared text, then the link unless the
    /// text already holds it.
    var body: String {
        guard let text else { return link?.absoluteString ?? "" }
        guard let link, !text.contains(link.absoluteString) else { return text }
        return text + "\n" + link.absoluteString
    }

    /// The Worker's MAX_MESSAGE_CHARS, counted as JavaScript counts.
    static let maxBodyLength = 4000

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
                if let url = try? webLink(text) {
                    guard input.link == nil || input.link == url else { throw ShareError.unsupported }
                    input.link = url
                } else {
                    // Ordinary text is the message itself.
                    let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !text.isEmpty else { throw ShareError.unsupported }
                    input.text = input.text.map { $0 + "\n\n" + text } ?? text
                }
            } else { throw ShareError.unsupported }
        }
        // Checked before anything goes up, so a refused send leaves no uploads behind.
        guard input.body.utf16.count <= maxBodyLength else { throw ShareError.length }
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
        // A photo goes as the app sends a picked one. A GIF keeps its
        // animation, and a picture ImageIO cannot read goes as a file.
        if type.conforms(to: .image), !type.conforms(to: .gif), let photo = SharePhoto.prepared(source) {
            guard photo.jpeg.count <= 25 * 1024 * 1024 else { throw ShareError.size }
            try photo.jpeg.write(to: target, options: [.withoutOverwriting, .completeFileProtection])
            let stem = source.deletingPathExtension().lastPathComponent
            return File(id: target, name: (stem.isEmpty ? "photo" : stem) + ".jpg", type: "image/jpeg",
                        size: photo.jpeg.count, width: photo.width, height: photo.height)
        }
        try FileManager.default.copyItem(at: source, to: target)
        return File(id: target, name: source.lastPathComponent,
                    type: type.preferredMIMEType ?? "application/octet-stream", size: size)
    }
}

/// ChatPhotos.prepared in the app, which this extension does not build:
/// no larger than 2560 pixels on its long side, upright, as a JPEG with
/// none of the original's metadata. Read from the file at that size, so a
/// full-size image is never decoded within the extension's memory budget.
enum SharePhoto {
    static let maxPixels = 2560

    static func prepared(_ file: URL) -> (jpeg: Data, width: Int, height: Int)? {
        guard let source = CGImageSourceCreateWithURL(file as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetType(source) != nil else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
              let encoded = Self.jpeg(image) ?? Self.standard(image).flatMap(Self.jpeg) else { return nil }
        return (encoded, image.width, image.height)
    }

    /// Only the pixels are written: a new image carries no EXIF, GPS or
    /// other properties of the one it was read from.
    private static func jpeg(_ image: CGImage) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        return CGImageDestinationFinalize(destination) ? data as Data : nil
    }

    /// A wide-colour or deep picture that JPEG cannot take as it is, drawn
    /// again in ordinary 8-bit sRGB on white.
    private static func standard(_ image: CGImage) -> CGImage? {
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8,
                                      bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        let rect = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        context.fill(rect)
        context.draw(image, in: rect)
        return context.makeImage()
    }
}
