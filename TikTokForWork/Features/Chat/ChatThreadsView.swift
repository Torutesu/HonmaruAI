import SwiftUI

/// Threads: every thread you started, answered or were named in, the newest
/// reply first — its first message and the last replies. Opening one reads
/// it, here and on every other device.
struct ChatThreadsView: View {
    @ObservedObject var store: ChatStore
    @State private var open = false
    @State private var directMessage: String?

    var body: some View {
        List {
            if store.threads.isEmpty && !store.loaded.contains("threads") {
                ChatSkeletonRows()
                    .listRowInsets(EdgeInsets()).listRowSeparator(.hidden).listRowBackground(Color.clear)
            } else if store.threads.isEmpty {
                ContentUnavailableView("No threads yet", systemImage: "bubble.left.and.bubble.right", description: Text("Reply in a thread, or be named in one, and it is kept here."))
                    .listRowBackground(Color.clear)
            }
            ForEach(store.threads) { item in
                Button {
                    Task { await store.openThread(item.parent); await store.markThreadRead(item) }
                    open = true
                } label: { row(item).contentShape(Rectangle()) }
                .buttonStyle(.plain)
            }
        }
        .listStyle(.plain)
        .navigationTitle("Threads")
        .toolbar {
            if store.unreadThreads > 0 {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Mark all as read") { Task { await store.markAllThreadsRead() } }
                        .accessibilityIdentifier("threads.markAll")
                }
            }
        }
        .refreshable { await store.loadThreads() }
        .task { await store.loadThreads(policy: .ifStale) }
        .sheet(isPresented: $open, onDismiss: { Task { await store.loadThreads() } }) {
            ChatThreadSheet(store: store, onOpenCard: { _ in })
                .environment(\.openTeammateDM, { directMessage = "dm:\($0)" })
        }
        .navigationDestination(item: $directMessage) { channel in ConversationView(view: channel, store: store) }
    }

    private func row(_ item: ChatThreadItem) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(verbatim: place(item.parent.channel)).font(.caption.weight(.bold)).foregroundStyle(Theme.Colors.textSecondary)
                if item.unread { Circle().fill(Theme.Colors.interactive).frame(width: 8, height: 8).accessibilityLabel("New replies") }
                Spacer()
                if let at = ChatDates.parse(item.lastReplyAt) { TimeAgo(date: at).font(.caption2).foregroundStyle(Theme.Colors.textTertiary) }
            }
            line(item.parent, first: true)
            ForEach(item.replies) { line($0, first: false) }
            if item.replyCount > item.replies.count {
                Text(String(localized: "\(item.replyCount - item.replies.count) more replies")).font(.caption.weight(.semibold)).foregroundStyle(Theme.Colors.interactive)
            }
        }
        .padding(.vertical, 6)
        .fontWeight(item.unread ? .semibold : nil)
    }

    private func line(_ m: ChatMessage, first: Bool) -> some View {
        HStack(alignment: .top, spacing: 8) {
            ChatAvatar(name: author(m), isAI: m.isAI, size: first ? 26 : 20, url: store.assets.avatar(of: m))
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: author(m)).font(.footnote.weight(.bold))
                Text(verbatim: m.isDeleted ? String(localized: "This message was deleted.") : (m.body.isEmpty ? "📎" : m.body)).font(.subheadline).lineLimit(first ? 4 : 2)
            }
        }
        .padding(.leading, first ? 0 : 14)
    }

    private func author(_ m: ChatMessage) -> String {
        m.isAI ? String(localized: "Your AI") : (m.mine ? String(localized: "You") : (m.authorName ?? String(localized: "a teammate")))
    }

    private func place(_ view: String) -> String {
        guard let c = store.conversation(for: view) else { return "" }
        return c.kind == .channel ? (c.isPrivate ? "🔒 \(c.name)" : "#\(c.name)") : c.name
    }
}

/// Preview the message and choose the destination before sending a copy.
struct ChatForwardSheet: View {
    @ObservedObject var store: ChatStore
    let message: ChatMessage
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var target: String?
    @State private var comment = ""
    @State private var showPrivate = false
    @State private var busy = false
    @State private var failed = false
    @State private var webLink: ChatStore.ForwardLink?
    @State private var linkFailed = false
    @State private var attempt = 0

    private var places: [ChatConversation] {
        let all = store.channels + store.groupConversations + store.people
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        return all.filter { $0.view != message.channel && (q.isEmpty || $0.name.lowercased().contains(q)) }
    }

    private var preview: some View {
        let restricted = store.isClosed(message.channel)
        let known = store.conversation(for: message.channel) != nil
        let includeContent = !restricted || (known && showPrivate)
        return Section {
            if restricted && known {
                Picker("Forward", selection: $showPrivate) {
                    Text("Only show link").tag(false)
                    Text("Show message").tag(true)
                }.pickerStyle(.segmented)
            }
            if includeContent {
                VStack(alignment: .leading, spacing: 6) {
                    Text(verbatim: message.isAI ? String(localized: "Your AI") : (message.authorName ?? String(localized: "a teammate")))
                        .font(.subheadline.weight(.semibold))
                    if !message.body.isEmpty {
                        Text(verbatim: message.body).font(.subheadline).lineLimit(5)
                    }
                    if let files = message.files, !files.isEmpty {
                        ChatAttachments(files: files)
                    }
                }
            }
            if let webLink {
                Link(destination: webLink.url) { Label("Link to message", systemImage: "link") }.frame(minHeight: 24)
            } else if linkFailed {
                HStack {
                    Text("Couldn’t load the message link.")
                    Spacer()
                    Button("Try again") { linkFailed = false; attempt += 1 }
                }
            } else {
                HStack { ProgressView(); Text("Preparing…") }
            }
        } footer: {
            if !includeContent {
                Text("This is from a private conversation, so only a link goes. Whoever can read the original can open it.")
            } else if restricted {
                Text("Everyone in the destination can see a copy of this message and its files.")
            } else {
                Text("The message goes with a line saying where it came from, and a link to it.")
            }
        }
    }

    var body: some View {
        NavigationStack {
            List {
                preview
                Section {
                    TextField(String(localized: "Add a message (optional)"), text: $comment, axis: .vertical).lineLimit(1...4)
                    if failed { Text("That did not send. Try again.").foregroundStyle(.red) }
                }
                Section {
                    ForEach(places) { c in
                        Button { target = c.view } label: {
                            HStack(spacing: 10) {
                                Image(systemName: c.kind == .channel ? (c.isPrivate ? "lock.fill" : "number") : c.kind == .group ? "person.2.fill" : c.kind == .agent ? "wand.and.stars" : "person.fill")
                                    .foregroundStyle(Theme.Colors.textSecondary).frame(width: 24)
                                Text(verbatim: c.name).foregroundStyle(Theme.Colors.textPrimary)
                                Spacer()
                                if target == c.view { Image(systemName: "checkmark").foregroundStyle(Theme.Colors.accent) }
                            }
                        }
                        .accessibilityAddTraits(target == c.view ? .isSelected : [])
                    }
                } header: { Text("Where to") }
            }
            .disabled(busy)
            .searchable(text: $query, prompt: Text("Find a conversation"))
            .navigationTitle("Forward").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    if busy {
                        ProgressView("Sending…")
                    } else {
                        Button("Send") { send() }
                            .disabled(target == nil || webLink == nil)
                    }
                }
            }
            .task(id: attempt) {
                webLink = await store.forwardLink(for: message)
                linkFailed = webLink == nil
            }
        }
        .environment(\.chatAssets, store.assets)
        .interactiveDismissDisabled(busy)
        .modifier(DataRuleAlerts(store: store) { dismiss() })
        .environment(\.chatDataRuleAlerts, true)
    }

    private func send() {
        guard let target, let webLink, !busy else { return }
        busy = true
        failed = false
        Task {
            if await store.forward(message, to: target, comment: comment, webLink: webLink, showPrivate: showPrivate) {
                dismiss()
            } else {
                failed = store.dataWarning == nil && store.dataBlocked == nil
            }
            busy = false
        }
    }
}
