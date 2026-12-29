import FeedCore
import SwiftUI

struct FeedsView: View {
    @Environment(AppModel.self) private var model
    @AppStorage("expandedFolders") private var expandedStorage = ""
    @State private var sheet: Sheet?
    @State private var prompt: Prompt?
    @State private var promptText = ""
    @State private var removal: LibraryRemoval?
    @State private var failure: String?

    enum Sheet: Identifiable {
        case add, settings
        case edit(Subscription)
        var id: String {
            switch self {
            case .add: "add"
            case .settings: "settings"
            case .edit(let feed): feed.id
            }
        }
    }

    enum Prompt: Equatable {
        case newBoard
        case renameBoard(Board)
        case renameFolder(String)

        var title: String {
            switch self {
            case .newBoard: "New Board"
            case .renameBoard(let board): "Rename “\(board.title)”"
            case .renameFolder(let folder): "Rename “\(folder)”"
            }
        }
    }

    var body: some View {
        List {
            Section {
                row("All Articles", systemImage: "tray.full", scope: .all)
                row("Recently Read", systemImage: "clock", scope: .recentlyRead)
                row("Annotated", systemImage: "highlighter", scope: .annotated)
            }
            if !model.library.favorites.isEmpty {
                Section("Favorites") {
                    ForEach(model.library.favorites, id: \.self) { scope in
                        row(model.library.title(of: scope), systemImage: scope.symbol, scope: scope)
                            .contextMenu { favoriteButton(scope) }
                    }
                }
            }
            Section("Boards") {
                ForEach(model.library.boards) { board in
                    row(board.title, systemImage: "rectangle.stack", scope: .board(board.id))
                        .contextMenu {
                            favoriteButton(.board(board.id))
                            Button("Rename…", systemImage: "pencil") { ask(.renameBoard(board), board.title) }
                            Button("Delete…", systemImage: "trash", role: .destructive) { removal = .board(board) }
                        }
                }
                Button("New Board…", systemImage: "plus") { ask(.newBoard) }
            }
            Section("Folders") {
                ForEach(model.library.folders) { folder in
                    folderRow(folder)
                    if expansion(of: folder.title).wrappedValue {
                        ForEach(folder.feeds) { feed in
                            feedRow(feed, in: folder.title).padding(.leading, 16)
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .overlay {
            if model.isLoaded, model.library.subscriptions.isEmpty {
                ContentUnavailableView {
                    Label("No Feeds Yet", systemImage: "dot.radiowaves.up.forward")
                } description: {
                    Text("Follow a site, or import an OPML file in Settings.")
                } actions: {
                    Button("Add a Feed") { sheet = .add }.buttonStyle(.borderedProminent).tint(.deepGreen)
                }
            }
        }
        .refreshable { await model.refresh() }
        .navigationTitle("Feeds")
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button("Settings", systemImage: "gearshape") { sheet = .settings }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("Add Feed", systemImage: "plus") { sheet = .add }
            }
        }
        .syncStatus()
        .undoBanner()
        .sheet(item: $sheet) { sheet in
            NavigationStack {
                switch sheet {
                case .add: AddFeedView()
                case .settings: SettingsView()
                case .edit(let feed): EditFeedView(feed: feed)
                }
            }
        }
        .alert(prompt?.title ?? "", isPresented: isPresent($prompt)) {
            TextField("Name", text: $promptText)
            Button("Cancel", role: .cancel) {}
            Button("Save") { [prompt] in commit(prompt) }
        }
        .confirmRemoval($removal) { item in
            Task {
                do { try await item.perform(using: model) } catch { failure = error.localizedDescription }
            }
        }
        .failureAlert($failure)
    }

    private func row(_ title: String, systemImage: String? = nil, scope: Scope) -> some View {
        NavigationLink(value: scope) {
            Group {
                if case .feed(let id) = scope, let feed = model.library.subscription(id) {
                    HStack(spacing: 10) {
                        FeedIcon(feed: feed, client: model.client)
                        Text(title)
                    }
                } else if let systemImage {
                    Label(title, systemImage: systemImage)
                } else {
                    Text(title)
                }
            }
            .unreadCount(model.counts.count(for: scope))
        }
    }

    private func favoriteButton(_ scope: Scope) -> some View {
        let isFavorite = model.library.favorites.contains(scope)
        return Button(
            isFavorite ? "Remove from Favorites" : "Add to Favorites", systemImage: isFavorite ? "heart.slash" : "heart"
        ) {
            model.toggleFavorite(scope)
        }
    }

    private func folderRow(_ folder: FolderGroup) -> some View {
        let scope = Scope.folder(folder.title)
        let expanded = expansion(of: folder.title)
        let isExpanded = expanded.wrappedValue
        return HStack(spacing: 0) {
            NavigationLink(value: scope) {
                HStack {
                    Text(folder.title).fontWeight(.semibold)
                    Spacer()
                    let count = model.counts.count(for: scope)
                    if count > 0 {
                        Text(count, format: .number).monospacedDigit().foregroundStyle(.secondary)
                    }
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .navigationLinkIndicatorVisibility(.hidden)
            .accessibilityIdentifier("folder-\(folder.title)")

            Button {
                withAnimation { expanded.wrappedValue.toggle() }
            } label: {
                Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(isExpanded ? "Collapse \(folder.title)" : "Expand \(folder.title)")
        }
        .contextMenu {
            Button("Mark All as Read", systemImage: "checkmark") {
                model.markRead(model.library.articles(in: scope, unreadOnly: true))
            }
            favoriteButton(scope)
            Button("Rename…", systemImage: "pencil") { ask(.renameFolder(folder.title), folder.title) }
            Button("Delete Folder…", systemImage: "trash", role: .destructive) { removal = .folder(folder.title) }
        }
        .swipeActions(allowsFullSwipe: false) {
            Button("Delete", systemImage: "trash") { removal = .folder(folder.title) }
                .tint(.red)
        }
    }

    private func feedRow(_ feed: Subscription, in folder: String) -> some View {
        NavigationLink(value: Scope.feed(feed.id)) {
            HStack(spacing: 10) {
                FeedIcon(feed: feed, client: model.client)
                VStack(alignment: .leading, spacing: 2) {
                    Text(feed.title)
                    if !feed.error.isEmpty {
                        Label("Not updating", systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
            .unreadCount(model.counts.count(for: .feed(feed.id)))
        }
        .contextMenu {
            Button("Mark All as Read", systemImage: "checkmark") {
                model.markRead(model.library.articles(in: .feed(feed.id), unreadOnly: true))
            }
            favoriteButton(.feed(feed.id))
            Button("Edit…", systemImage: "pencil") { sheet = .edit(feed) }
            if let url = URL(string: feed.htmlUrl), url.scheme != nil {
                Link(destination: url) { Label("Open Website", systemImage: "safari") }
            }
            if feed.folders.count > 1 {
                Button("Remove from \(folder)…", systemImage: "folder.badge.minus", role: .destructive) {
                    removal = .membership(feed, folder)
                }
            }
            Button("\(LibraryRemoval.feed(feed).action)…", systemImage: "minus.circle", role: .destructive) { removal = .feed(feed) }
        }
    }

    private func expansion(of folder: String) -> Binding<Bool> {
        Binding {
            expandedStorage.split(separator: "\n").contains(Substring(folder))
        } set: { isExpanded in
            var open = Set(expandedStorage.split(separator: "\n").map(String.init))
            if isExpanded { open.insert(folder) } else { open.remove(folder) }
            expandedStorage = open.sorted().joined(separator: "\n")
        }
    }

    private func ask(_ prompt: Prompt, _ text: String = "") {
        promptText = text
        self.prompt = prompt
    }

    private func commit(_ prompt: Prompt?) {
        let text = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        switch prompt {
        case .newBoard: model.createBoard(text)
        case .renameBoard(let board): model.renameBoard(board.id, text)
        case .renameFolder(let folder): edit { try await $0.renameFolder(folder, to: text) }
        case nil: break
        }
    }

    private func edit(_ change: @escaping @MainActor (FeedClient) async throws -> Void) {
        Task {
            do { try await model.editSubscriptions(change) } catch { failure = error.localizedDescription }
        }
    }
}

enum LibraryRemoval {
    case board(Board)
    case feed(Subscription)
    case membership(Subscription, String)
    case folder(String)

    var title: String {
        switch self {
        case .folder(let name): "Delete “\(name)”?"
        case .board(let board): "Delete “\(board.title)”?"
        case .membership(let feed, let name): "Remove “\(feed.title)” from “\(name)”?"
        case .feed(let feed): "Unfollow “\(feed.title)”?"
        }
    }

    var consequence: String {
        switch self {
        case .folder: "Only feeds unique to this folder are unfollowed. Articles you saved, annotated or put on a board are kept."
        case .board: "Articles stay in your feeds, but this collection can’t be restored."
        case .membership: "You’ll still follow this feed in its other folders."
        case .feed: "This removes the feed from all folders. Its articles are removed, except those you saved, annotated or put on a board."
        }
    }

    var action: String {
        switch self {
        case .board: "Delete Board"
        case .folder: "Delete Folder"
        case .membership: "Remove from Folder"
        case .feed(let feed): feed.folders.count > 1 ? "Unfollow Everywhere" : "Unfollow"
        }
    }

    @MainActor
    func perform(using model: AppModel) async throws {
        switch self {
        case .board(let board): model.deleteBoard(board.id)
        case .folder(let name): try await model.editSubscriptions { try await $0.deleteFolder(name) }
        case .membership(let feed, let name): try await model.editSubscriptions { try await $0.remove(feed.id, from: name) }
        case .feed(let feed): try await model.editSubscriptions { try await $0.unsubscribe(feed.id) }
        }
    }
}

private struct FeedIcon: View {
    let feed: Subscription
    let client: FeedClient?
    @State private var image: CGImage?

    private struct Source: Equatable {
        let site: String
        let connection: ServerConnection?
    }

    var body: some View {
        Group {
            if let image {
                Image(decorative: image, scale: 3).resizable().scaledToFit()
            } else {
                Image(systemName: "globe").font(.system(size: 14)).foregroundStyle(.secondary)
                    .frame(width: 20, height: 20).background(.quaternary)
            }
        }
        .frame(width: 20, height: 20)
        .clipShape(RoundedRectangle(cornerRadius: 4))
        .accessibilityHidden(true)
        .task(id: Source(site: feed.htmlUrl.isEmpty ? feed.xmlUrl : feed.htmlUrl, connection: client?.connection)) {
            image = nil
            guard let client else { return }
            let result = await Favicons.shared.image(for: feed, client: client)
            if !Task.isCancelled { image = result }
        }
    }
}

extension Scope {
    fileprivate var symbol: String {
        switch self {
        case .folder: "folder"
        case .board: "rectangle.stack"
        default: "dot.radiowaves.up.forward"
        }
    }
}

func isPresent<T: Sendable>(_ value: Binding<T?>) -> Binding<Bool> {
    Binding {
        value.wrappedValue != nil
    } set: {
        if !$0 { value.wrappedValue = nil }
    }
}

extension View {
    func unreadCount(_ count: Int) -> some View {
        badge(count > 0 ? Text(count, format: .number).monospacedDigit() : nil)
    }

    func confirmRemoval(_ selection: Binding<LibraryRemoval?>, perform: @escaping (LibraryRemoval) -> Void) -> some View {
        confirmationDialog(
            selection.wrappedValue?.title ?? "", isPresented: isPresent(selection), titleVisibility: .visible,
            presenting: selection.wrappedValue
        ) { item in
            Button(item.action, role: .destructive) { perform(item) }
            Button("Cancel", role: .cancel) {}
        } message: { item in
            Text(item.consequence)
        }
    }

    func failureAlert(_ message: Binding<String?>) -> some View {
        alert("That Didn’t Work", isPresented: isPresent(message)) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(message.wrappedValue ?? "")
        }
    }
}
