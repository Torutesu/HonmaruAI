// swiftc -j 1 HonmaruShare/ShareInput.swift scripts/test-ios-share.swift -o /tmp/test-ios-share && /tmp/test-ios-share
import Foundation
import UniformTypeIdentifiers

@main
struct ShareInputTests {
    static func main() async throws {
        for value in ["file:///etc/passwd", "javascript:alert(1)", "https://user:pass@example.org", "plain text"] {
            precondition((try? ShareInput.webLink(value)) == nil)
        }
        let link = try ShareInput.webLink(" https://example.org/a?q=1#part\n")
        precondition(link.absoluteString == "https://example.org/a?q=1#part")

        let fm = FileManager.default
        let directory = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: directory) }
        let file = directory.appendingPathComponent("share.pdf")
        try Data().write(to: file)
        precondition((try? ShareInput.copy(file, type: .pdf, directory: directory)) == nil)
        let handle = try FileHandle(forWritingTo: file)
        try handle.truncate(atOffset: 25 * 1024 * 1024 + 1)
        try handle.close()
        precondition((try? ShareInput.copy(file, type: .pdf, directory: directory)) == nil)
        let bytes = Data("%PDF".utf8)
        try bytes.write(to: file)
        let attachment = try ShareInput.copy(file, type: .pdf, directory: directory)
        try fm.removeItem(at: file)
        let copied = try Data(contentsOf: attachment.id)
        precondition(copied == bytes && attachment.name == "share.pdf" && attachment.type == "application/pdf")
        let many = Array(repeating: NSItemProvider(), count: 11)
        let rejected = try? await ShareInput.load(many, directory: directory)
        precondition(rejected == nil)
        print("Share input checks passed")
    }
}
