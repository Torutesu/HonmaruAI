import SwiftUI
import ImageIO

final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        guard let context = extensionContext else { return }
        let providers = context.inputItems.compactMap { $0 as? NSExtensionItem }.flatMap { $0.attachments ?? [] }
        let host = UIHostingController(rootView: ShareReview(providers: providers) { [weak self] sent in
            guard let context = self?.extensionContext else { return }
            if sent {
                context.completeRequest(returningItems: nil)
            } else {
                context.cancelRequest(withError: CocoaError(.userCancelled))
            }
        })
        addChild(host)
        host.view.frame = view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(host.view)
        host.didMove(toParent: self)
    }
}

private struct ShareReview: View {
    let providers: [NSItemProvider]
    let finish: (Bool) -> Void
    @State private var directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    @State private var sender: ShareSender?
    @State private var input: ShareInput?
    @State private var chats: [ShareSender.Destination] = []
    @State private var selected: String?
    @State private var failure: String?
    @State private var sending = false

    var body: some View {
        NavigationStack {
            List {
                if let failure {
                    Text(failure)
                } else if let input, let sender {
                    Section {
                        if let text = input.text { Text(verbatim: text).lineLimit(8) }
                        if let link = input.link { Text(verbatim: link.absoluteString) }
                        ForEach(input.files) { file in
                            HStack {
                                if file.type.hasPrefix("image/") {
                                    ShareThumbnail(file: file.id)
                                }
                                VStack(alignment: .leading) {
                                    Text(verbatim: file.name)
                                    Text(ByteCountFormatter.string(fromByteCount: Int64(file.size), countStyle: .file))
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    } header: {
                        Text(verbatim: sender.session.org)
                    } footer: {
                        // Photos were made ready without their metadata; other files go as they are.
                        if input.files.contains(where: { $0.width == nil }) {
                            Text("Original files may include location and other metadata.")
                        }
                    }
                    Section("Choose a chat") {
                        if chats.isEmpty { Text("No chats available.") }
                        ForEach(chats) { chat in
                            Button {
                                selected = chat.id
                            } label: {
                                HStack {
                                    Text(verbatim: chat.name)
                                    Spacer()
                                    if selected == chat.id { Image(systemName: "checkmark") }
                                }
                            }
                            .accessibilityAddTraits(selected == chat.id ? .isSelected : [])
                            .disabled(sending)
                        }
                    }
                } else {
                    ProgressView()
                }
            }
            .navigationTitle("Honmaru")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { cleanup(); finish(false) }.disabled(sending)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if sending { ProgressView() }
                    else {
                        Button("Send") { sending = true }
                            .disabled(selected == nil || failure != nil)
                    }
                }
            }
        }
        .interactiveDismissDisabled(sending)
        .task { await prepare() }
        .task(id: sending) {
            guard sending, let sender, let input, let chat = chats.first(where: { $0.id == selected }) else { return }
            do {
                try await sender.send(input, to: chat)
                cleanup()
                finish(true)
            } catch {
                failure = message(error, fallback: .uncertain)
                sending = false
            }
        }
        .onDisappear { cleanup() }
    }

    private func prepare() async {
        do {
            guard let session = ShareSession.read(),
                  let host = Bundle.main.object(forInfoDictionaryKey: "RelayHost") as? String,
                  let base = URL(string: "https://\(host)") else { throw ChatService.Failure.notSignedIn }
            let sender = ShareSender(session: session, base: base)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                    attributes: [.protectionKey: FileProtectionType.complete])
            let loaded = try await ShareInput.load(providers, directory: directory)
            try Task.checkCancellation()
            chats = try await sender.destinations()
            self.sender = sender
            input = loaded
        } catch {
            cleanup()
            failure = message(error, fallback: .unavailable)
        }
    }

    private func message(_ error: Error, fallback: ShareError) -> String {
        if case ChatService.Failure.notSignedIn = error {
            return String(localized: "Open Honmaru and sign in, then share again.")
        }
        if let known = error as? ChatService.Failure { return known.localizedDescription }
        return (error as? ShareError ?? fallback).localizedDescription
    }

    private func cleanup() {
        try? FileManager.default.removeItem(at: directory)
    }
}

private struct ShareThumbnail: View {
    let file: URL
    @State private var preview: UIImage?

    var body: some View {
        Group {
            if let preview {
                Image(uiImage: preview).resizable().scaledToFit()
            } else {
                Image(systemName: "photo")
            }
        }
        .frame(width: 56, height: 56)
        .task(id: file) {
            guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
                  let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true,
                    kCGImageSourceThumbnailMaxPixelSize: 168
                  ] as CFDictionary) else { return }
            preview = UIImage(cgImage: image)
        }
    }
}
