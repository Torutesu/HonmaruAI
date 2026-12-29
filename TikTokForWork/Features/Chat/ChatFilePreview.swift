import SwiftUI
import AVKit
import QuickLook

/// Signed attachment URLs are data sources, never external navigation.
struct ChatFilePreview: View {
    let file: ChatFile
    let url: URL
    /// Asks for a new address for the file now, for a player whose address
    /// stopped opening: nil when there is none newer.
    var onExpired: (@MainActor () async -> URL?)? = nil
    var preparePhoto: (@MainActor () async throws -> URL)? = nil
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if file.type.hasPrefix("video/") || file.type.hasPrefix("audio/") {
                    ChatMediaPlayer(url: url, onExpired: onExpired)
                } else {
                    ChatDocumentPreview(file: file, url: url, preparePhoto: preparePhoto)
                        .id(preparePhoto == nil ? nil : file.id)
                }
            }
            .navigationTitle(file.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Close") { dismiss() } } }
        }
    }
}

/// AVPlayer streams ranges from R2; opening a video does not download it all.
///
/// It goes on asking for ranges at the address its item was made with, and
/// that address is signed for minutes. A renewed one, handed down while the
/// preview is open, replaces the item — at the same place, playing if it
/// was — and so does a new one asked for when the address it has stops
/// opening. Only when there is none newer is the failure shown, with Try
/// again; an address the reader may no longer have is not asked for over
/// and over.
private struct ChatMediaPlayer: View {
    let url: URL
    let onExpired: (@MainActor () async -> URL?)?
    @State private var item: AVPlayerItem
    @State private var player: AVPlayer
    /// The address `item` plays from.
    @State private var source: URL
    /// Where to go on from once a replaced item is ready.
    @State private var resumeAt: CMTime?
    @State private var failed = false

    init(url: URL, onExpired: (@MainActor () async -> URL?)? = nil) {
        self.url = url
        self.onExpired = onExpired
        let item = AVPlayerItem(url: url)
        _item = State(initialValue: item)
        _player = State(initialValue: AVPlayer(playerItem: item))
        _source = State(initialValue: url)
    }

    var body: some View {
        Group {
            if failed {
                VStack(spacing: 16) {
                    ContentUnavailableView("Unable to preview this file", systemImage: "exclamationmark.triangle",
                        description: Text("The file may have expired or its format may not be supported. Reopen the conversation and try again."))
                    Button("Try again") { Task { await retry() } }
                }
            } else {
                VideoPlayer(player: player)
            }
        }
        .onAppear { player.play() }
        .onDisappear { player.pause() }
        .onChange(of: url) { _, next in adopt(next) }
        // Watched per item: a replaced one is watched in its place.
        .task(id: ObjectIdentifier(item)) {
            for await status in item.publisher(for: \.status).values {
                await settle(status)
            }
        }
    }

    @MainActor private func settle(_ status: AVPlayerItem.Status) async {
        switch status {
        case .readyToPlay:
            failed = false
            if let at = resumeAt {
                resumeAt = nil
                _ = await player.seek(to: at, toleranceBefore: .zero, toleranceAfter: .zero)
            }
        case .failed:
            await recover()
        default:
            break
        }
    }

    /// Its address stopped opening: the newer one already handed down, or
    /// one asked for now; failed only when there is none.
    @MainActor private func recover() async {
        if url != source { adopt(url, play: true); return }
        if let next = await onExpired?(), next != source { adopt(next, play: true); return }
        failed = true
    }

    /// Try again: a new address if there is one, else the same one afresh.
    @MainActor private func retry() async {
        if let next = await onExpired?(), next != source { adopt(next, play: true) } else { adopt(url, force: true, play: true) }
    }

    /// Plays from `next` instead, from where it had got to, and playing if
    /// it was — or, after a failure, playing as it does when it is opened.
    @MainActor private func adopt(_ next: URL, force: Bool = false, play: Bool? = nil) {
        guard force || next != source else { return }
        let at = player.currentTime()
        let playing = play ?? (player.rate != 0)
        let replacement = AVPlayerItem(url: next)
        resumeAt = at.isNumeric && at.seconds > 0 ? at : nil
        source = next
        item = replacement
        failed = false
        player.replaceCurrentItem(with: replacement)
        if playing { player.play() }
    }
}

/// Quick Look reads a temporary local file, supporting image zoom and documents
/// without passing a signed storage URL to Safari.
private struct ChatDocumentPreview: View {
    let file: ChatFile
    let url: URL
    let preparePhoto: (@MainActor () async throws -> URL)?
    @Environment(\.scenePhase) private var scenePhase
    @State private var isVisible = false
    @StateObject private var load = ChatPreviewLoad()

    var body: some View {
        ZStack {
            if let localURL = load.localURL {
                if QLPreviewController.canPreview(localURL as NSURL) {
                    AttachmentQuickLook(url: localURL)
                } else {
                    VStack(spacing: 16) {
                        ContentUnavailableView("Unable to preview this file", systemImage: "doc")
                        ShareLink(item: localURL) { Label("Share", systemImage: "square.and.arrow.up") }
                    }
                }
            } else if load.failed {
                VStack(spacing: 16) {
                    ContentUnavailableView("Unable to preview this file", systemImage: "exclamationmark.triangle",
                        description: Text("The file may have expired or its format may not be supported. Reopen the conversation and try again."))
                    Button("Try again") { start() }
                }
            } else {
                ProgressView()
            }
        }
        .onAppear {
            isVisible = true
            start()
        }
        .onDisappear {
            isVisible = false
            load.stop()
        }
        .onChange(of: scenePhase) { _, phase in
            guard isVisible, preparePhoto != nil else { return }
            if phase == .background { load.pause() }
            if phase == .active, !load.failed { start() }
        }
        .onChange(of: url) { _, _ in
            guard isVisible, preparePhoto != nil else { return }
            // A pending request belongs to the old signature. A completed
            // preview belongs to the file while the sheet still has access.
            load.pause()
            start()
        }
    }

    @MainActor private func start() {
        guard preparePhoto == nil || scenePhase != .background else { return }
        load.start { [preparePhoto, url, name = file.name] in
            if let preparePhoto { return try await preparePhoto() }
            let (download, response) = try await URLSession.shared.download(from: url)
            defer { try? FileManager.default.removeItem(at: download) }
            try Task.checkCancellation()
            guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
                throw URLError(.badServerResponse)
            }
            return try await ChatPreviewFile.prepare(name: name, source: .download(download))
        }
    }
}

@MainActor
final class ChatPreviewLoad: ObservableObject {
    @Published private(set) var localURL: URL?
    @Published private(set) var failed = false
    private var task: Task<Void, Never>?

    func start(_ prepare: @escaping @MainActor () async throws -> URL) {
        guard task == nil, localURL == nil else { return }
        failed = false
        task = Task { [weak self] in
            defer { if !Task.isCancelled { self?.task = nil } }
            do {
                try Task.checkCancellation()
                let target = try await prepare()
                // Cancellation can race with a completed write.
                guard !Task.isCancelled, let self else {
                    ChatPreviewFile.remove(target)
                    return
                }
                self.localURL = target
            } catch {
                if !Task.isCancelled { self?.failed = true }
            }
        }
    }

    func pause() {
        task?.cancel()
        task = nil
        failed = false
    }

    func stop() {
        pause()
        if let localURL {
            ChatPreviewFile.remove(localURL)
            self.localURL = nil
        }
    }
}

enum ChatPreviewFile {
    enum Source: Sendable {
        case original(Data)
        case download(URL)
    }

    // File creation and writes run off the main actor.
    nonisolated static func prepare(name: String, source: Source) async throws -> URL {
        try Task.checkCancellation()
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("honmaru-preview-\(UUID().uuidString)", isDirectory: true)
        let leaf = (name as NSString).lastPathComponent
        let target = folder.appendingPathComponent(leaf.isEmpty || leaf == "." || leaf == ".." ? "attachment" : leaf)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            switch source {
            case .original(let bytes): try bytes.write(to: target, options: .atomic)
            case .download(let download): try FileManager.default.moveItem(at: download, to: target)
            }
            #if os(iOS)
            // A moved download can inherit weaker protection from URLSession.
            try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: target.path)
            #endif
            try Task.checkCancellation()
            return target
        } catch {
            remove(target)
            throw error
        }
    }

    static func remove(_ target: URL) {
        try? FileManager.default.removeItem(at: target.deletingLastPathComponent())
    }
}

struct ChatPhotoOriginal {
    let id = UUID()
    let source: URL
    let tag: String
    let data: Data

    init?(data: Data, response: HTTPURLResponse, source: URL) {
        guard response.statusCode == 200, response.url == source, !data.isEmpty,
              data.count <= ChatPhotoOriginals.entryByteLimit,
              let tag = response.value(forHTTPHeaderField: "ETag"),
              tag.utf8.count <= 256, tag.utf8.count >= 2,
              tag.utf8.first == 34, tag.utf8.last == 34,
              tag.utf8.dropFirst().dropLast().allSatisfy({ $0 == 33 || (35...126).contains($0) })
        else { return nil }
        self.source = source
        self.tag = tag
        self.data = data
    }
}

struct ChatPhotoOriginals {
    static let byteLimit = 8 * 1024 * 1024
    static let entryByteLimit = 5 * 1024 * 1024
    private var entries: [(fileID: String, original: ChatPhotoOriginal)] = []
    private(set) var retainedBytes = 0
    private(set) var generation = UUID()

    struct Validator {
        let id: UUID
        let tag: String
        let source: URL
    }

    mutating func insert(_ original: ChatPhotoOriginal, for fileID: String, generation: UUID) {
        // A download already in flight when memory was reclaimed may still display.
        // Its compressed bytes should not fill the cache again.
        guard self.generation == generation else { return }
        remove(fileID)
        while retainedBytes + original.data.count > Self.byteLimit || entries.count >= 8 {
            retainedBytes -= entries.removeFirst().original.data.count
        }
        entries.append((fileID, original))
        retainedBytes += original.data.count
    }

    mutating func discardAll() {
        self = ChatPhotoOriginals()
    }

    mutating func remove(_ fileID: String, matching id: UUID? = nil) {
        guard let index = entries.firstIndex(where: { $0.fileID == fileID && (id == nil || $0.original.id == id) }) else { return }
        retainedBytes -= entries.remove(at: index).original.data.count
    }

    func validator(for fileID: String, source: URL) -> Validator? {
        guard let original = entries.first(where: { $0.fileID == fileID })?.original,
              original.source == source else { return nil }
        return Validator(id: original.id, tag: original.tag, source: source)
    }

    func confirmed(for fileID: String, validator: Validator, response: HTTPURLResponse) -> Data? {
        guard response.statusCode == 304, response.url == validator.source,
              response.value(forHTTPHeaderField: "ETag") == validator.tag,
              let original = entries.first(where: { $0.fileID == fileID && $0.original.id == validator.id })?.original
        else { return nil }
        return original.data
    }
}

@MainActor
enum ChatPhotoPreview {
    static func prepare(
        name: String, request: URLRequest, session: URLSession,
        validateLease: () throws -> Void, confirmedOriginal: (HTTPURLResponse) -> Data?
    ) async throws -> URL {
        try validateLease()
        var request = request
        if request.value(forHTTPHeaderField: "If-None-Match") != nil {
            // A redirect cannot vouch for bytes served at the original address.
            let (download, response) = try await session.download(for: request, delegate: RejectRedirects())
            defer { try? FileManager.default.removeItem(at: download) }
            try validateLease()
            guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
            let original = confirmedOriginal(http)
            if http.statusCode == 200 {
                return try await ChatPreviewFile.prepare(name: name, source: .download(download))
            }
            if let original {
                let target = try await ChatPreviewFile.prepare(name: name, source: .original(original))
                do {
                    try validateLease()
                    if confirmedOriginal(http) != nil { return target }
                } catch {
                    ChatPreviewFile.remove(target)
                    throw error
                }
                ChatPreviewFile.remove(target)
            }
            guard (300...399).contains(http.statusCode) else { throw URLError(.badServerResponse) }
            request.setValue(nil, forHTTPHeaderField: "If-None-Match")
        }

        try validateLease()
        let (download, response) = try await session.download(for: request)
        defer { try? FileManager.default.removeItem(at: download) }
        try validateLease()
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return try await ChatPreviewFile.prepare(name: name, source: .download(download))
    }

    private final class RejectRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(
            _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
        ) {
            completionHandler(nil)
        }
    }
}

private struct AttachmentQuickLook: UIViewControllerRepresentable {
    let url: URL
    func makeCoordinator() -> Coordinator { Coordinator(url: url) }
    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }
    func updateUIViewController(_ controller: QLPreviewController, context: Context) {
        if context.coordinator.url != url { context.coordinator.url = url; controller.reloadData() }
    }
    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
    }
}

/// One row per source. Keep gallery pages separate from the conversation's
/// read position and its cache of top-level messages.
struct ChatSharedItems: View {
    struct Item: Decodable, Identifiable {
        let id: String
        let parentId: String?
        let authorName: String?
        let at: String
        let files: [ChatFile]
        let links: [String]
    }

    private struct Page: Decodable {
        let items: [Item]
        let nextCursor: String?
    }

    let channel: String
    let orgId: String
    let base: URL
    let onSource: (Item) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var items: [Item] = []
    @State private var cursor: String?
    @State private var loading = true
    @State private var failed = false
    @State private var request = 0

    var body: some View {
        NavigationStack {
            List {
                ForEach(items) { item in
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text(verbatim: item.authorName ?? String(localized: "Your AI"))
                                .font(.subheadline.weight(.semibold))
                            Spacer()
                            if let date = ChatDates.parse(item.at) {
                                Text(date, style: .date).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        ChatAttachments(files: item.files)
                        ForEach(item.links, id: \.self) { link in
                            if let url = URL(string: link), ["https", "http"].contains(url.scheme?.lowercased() ?? "") {
                                Link(destination: url) {
                                    Label { Text(verbatim: link).lineLimit(2) } icon: { Image(systemName: "link") }
                                }
                                .buttonStyle(.borderless)
                            }
                        }
                        Button("Go to the message") { onSource(item); dismiss() }
                            .font(.footnote).buttonStyle(.borderless)
                    }
                    .padding(.vertical, 6)
                }
                if loading {
                    ProgressView().frame(maxWidth: .infinity)
                } else if failed {
                    Text("Could not load shared items.")
                    Button("Try again") { reload() }
                } else if cursor != nil {
                    // A request reads a bounded stretch of history, so a page can
                    // come back empty with more to read; say so instead of
                    // offering a lone "Load more".
                    if items.isEmpty {
                        Text("Nothing shared in recent messages").foregroundStyle(.secondary)
                        Button("Look further back") { reload() }
                    } else {
                        Button("Load more") { reload() }
                    }
                }
            }
            .overlay {
                if items.isEmpty && !loading && !failed && cursor == nil {
                    ContentUnavailableView("Nothing shared yet", systemImage: "photo.on.rectangle")
                }
            }
            .navigationTitle("Photos, files and links")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
            .task(id: request) { await load() }
            .onReceive(NotificationCenter.default.publisher(for: .chatMembersChanged)) { _ in restart() }
            .onReceive(NotificationCenter.default.publisher(for: .chatMessageEvent)) { note in
                struct Envelope: Decodable { let message: ChatMessage }
                guard let data = note.object as? Data,
                      let message = try? JSONDecoder().decode(Envelope.self, from: data).message,
                      message.channel == channel, message.isDeleted || message.editedAt != nil,
                      loading || items.contains(where: { $0.id == message.id || $0.parentId == message.id }) else { return }
                restart()
            }
        }
    }

    private func restart() {
        items = []
        cursor = nil
        reload()
    }

    private func reload() {
        loading = true
        request += 1
    }

    private func load() async {
        var query = ["orgId": orgId, "channel": channel, "shared": "1", "limit": "24"]
        query["before"] = cursor
        do {
            let page = try await ChatService.call("GET", "/channels/details", base: base, query: query, as: Page.self)
            guard !Task.isCancelled else { return }
            items += page.items
            cursor = page.nextCursor
            failed = false
        } catch {
            guard !Task.isCancelled else { return }
            items = []
            cursor = nil
            failed = true
        }
        loading = false
    }
}
