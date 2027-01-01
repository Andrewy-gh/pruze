import FeedCore
import SwiftUI

struct StreamView: View {
    var scope: Scope

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    // Each feed, folder and collection remembers its own view.
    @AppStorage private var layout: ListLayout
    @AppStorage private var unreadOnly: Bool
    @AppStorage private var oldestFirst: Bool
    @AppStorage(SettingsKey.markOnScroll) private var markOnScroll = true

    /// Which rows are listed. It is fixed until the user refreshes or changes the filter, so an
    /// article read from an unread-only list stays put instead of shifting the rows under a finger.
    /// Collections ignore it and always list what they hold now.
    @State private var ids: [String]?
    @State private var streamFilter: StreamFilter = .latest
    @State private var newCount = 0
    @Environment(\.scenePhase) private var scenePhase
    @State private var scrollingByHand = false
    @State private var listTop = 0.0
    @State private var confirmsClear = false
    @State private var removal: LibraryRemoval?
    @State private var isRemoving = false
    @State private var failure: String?

    init(scope: Scope) {
        self.scope = scope
        let key = scope.viewKey
        let defaults = UserDefaults.standard
        let layout = defaults.string(forKey: SettingsKey.layout).flatMap(ListLayout.init) ?? .magazine
        _layout = AppStorage(wrappedValue: layout, "\(SettingsKey.layout).\(key)")
        _unreadOnly = AppStorage(wrappedValue: scope != .all, "\(SettingsKey.unreadOnly).\(key)")
        _oldestFirst = AppStorage(wrappedValue: false, "\(SettingsKey.oldestFirst).\(key)")
    }

    var body: some View {
        let ids = scope.isCollection ? currentIds() : ids ?? currentIds()
        let articles = ids.compactMap(model.article)
        let attribution = model.library.attribution(in: scope, streamFilter: streamFilter)
        let shownIds = articles.map(\.id)
        let hasStories = scope == .readLater && !model.library.savedNewsletterStories.isEmpty
        List {
            if hasStories {
                Section("Newsletter stories on this device") {
                    let read = model.library.readNewsletterLinks
                    ForEach(model.library.savedNewsletterStories) { story in
                        NewsletterStoryRow(story: story, read: read.contains(story.id))
                            .buttonStyle(.borderless)
                    }
                }
            }
            if newCount > 0, !articles.isEmpty {
                Button("Show \(newCount) New", systemImage: "arrow.up") { reload() }
                    .frame(maxWidth: .infinity)
            }
            ForEach(articles) { article in
                let link = ArticleLink(article: article, ids: shownIds, layout: layout, showsSource: !isSingleFeed)
                    .accessibilityIdentifier("stream-article-\(article.id)")
                Group {
                    if let story = attribution(article) {
                        VStack(alignment: .leading, spacing: 8) {
                            link.buttonStyle(.plain)
                            StoryAttribution(story: story)
                        }
                    } else {
                        link
                    }
                }
                .onGeometryChange(for: Bool.self) { [listTop] in
                    $0.frame(in: .global).maxY < listTop
                } action: { wasAbove, isAbove in
                    if !wasAbove, isAbove { scrolledPast(article) }
                }
            }
        }
        .listStyle(.plain)
        // Rows can cross listTop during layout, restoration or sync without a finger moving.
        .onScrollPhaseChange { _, phase in
            scrollingByHand = phase == .interacting || (scrollingByHand && phase == .decelerating)
        }
        .onDisappear { scrollingByHand = false }
        .onChange(of: scenePhase) { scrollingByHand = false }
        .onGeometryChange(for: Double.self) {
            $0.frame(in: .global).minY + $0.safeAreaInsets.top
        } action: {
            listTop = $0
        }
        .overlay { if articles.isEmpty && !hasStories { emptyState } }
        .safeAreaInset(edge: .top, spacing: 0) {
            if offersFilters { filterBar }
        }
        .refreshable {
            await model.refresh()
            reload()
        }
        .navigationTitle(model.library.title(of: scope))
        .toolbar { toolbar(articles) }
        .confirmationDialog("Clear Read Later?", isPresented: $confirmsClear, titleVisibility: .visible) {
            Button("Clear \(articles.count) Articles", role: .destructive) { model.removeFromReadLater(shownIds) }
        } message: {
            Text("The articles stay in their feeds, but this list can’t be restored.")
        }
        .confirmRemoval($removal, perform: remove)
        .failureAlert($failure)
        .syncStatus()
        .undoBanner()
        .onAppear { if self.ids == nil { reload() } }
        .onChange(of: streamFilter) { reload() }
        .onChange(of: selectedFeeds) { reload() }
        .onChange(of: folderFeedIDs) { reload() }
        .onChange(of: unreadOnly) { reload() }
        .onChange(of: oldestFirst) { reload() }
        .onChange(of: model.library.shorts) { reload() }
        .onChange(of: model.library.streamRevision) { reload() }
        .onChange(of: model.library.cursor) { if articles.isEmpty { reload() } else { countNew() } }
    }

    private var offersFilters: Bool {
        if case .folder = scope { return true }
        return scope == .all
    }

    private var selectedFeeds: Set<String>? {
        streamFilter == .latest ? nil : model.library.feedIDs(matching: streamFilter)
    }

    private var filterBar: some View {
        ScrollView(.horizontal) {
            HStack {
                ForEach([StreamFilter.latest, .quiet, .favorites], id: \.self) { filter in
                    Button(filter.title) { streamFilter = filter }
                        .tint(streamFilter == filter ? Color.deepGreen : Color.secondary)
                        .accessibilityAddTraits(streamFilter == filter ? .isSelected : [])
                }
                Menu {
                    ForEach(FeedBand.allCases, id: \.self) { band in
                        Button(band.rawValue) { streamFilter = .band(band) }
                    }
                } label: {
                    if case .band(let band) = streamFilter {
                        Label(band.rawValue, systemImage: "slider.horizontal.3")
                    } else {
                        Label("Posting frequency", systemImage: "slider.horizontal.3").labelStyle(.iconOnly)
                    }
                }
                .tint(Color.deepGreen)
            }
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .font(.subheadline)
            .padding(.horizontal)
            .padding(.vertical, 8)
        }
        .scrollIndicators(.hidden)
        .background(.bar)
    }

    private var folderFeedIDs: Set<String>? {
        guard case .folder(let name) = scope else { return nil }
        return Set(model.library.subscriptions.filter { $0.folders.contains(name) }.map(\.id))
    }

    private var isSingleFeed: Bool { if case .feed = scope { true } else { false } }

    /// The YouTube feed shown here, while Shorts are hidden.
    private var shortsFeed: String? {
        guard case .feed(let id) = scope, model.library.shorts.isOn, model.library.subscription(id)?.isYouTube == true
        else { return nil }
        return id
    }

    private func currentIds() -> [String] {
        model.library.articles(in: scope, unreadOnly: unreadOnly && !scope.isCollection, oldestFirst: oldestFirst,
            streamFilter: streamFilter).map(\.id)
    }

    private func reload() {
        ids = currentIds()
        newCount = 0
    }

    private func countNew() {
        guard !scope.isCollection, let ids else { return }
        newCount = Set(currentIds()).subtracting(ids).count
    }

    /// Only the Main Feed marks articles read this way, and never Backfill.
    private func scrolledPast(_ article: Article) {
        guard scrollingByHand, scenePhase == .active, markOnScroll, streamFilter != .quiet,
            model.library.canMarkOnScroll(article, in: scope) else { return }
        model.setRead(true, article.id)
    }

    private var streamRemoval: LibraryRemoval? {
        switch scope {
        case .feed(let id): model.library.subscription(id).map(LibraryRemoval.feed)
        case .folder(let name): model.library.subscriptions.contains { $0.folders.contains(name) } ? .folder(name) : nil
        default: nil
        }
    }

    private func remove(_ item: LibraryRemoval) {
        guard !isRemoving else { return }
        isRemoving = true
        Task {
            defer { isRemoving = false }
            do {
                try await item.perform(using: model)
                dismiss()
            } catch {
                failure = error.localizedDescription
            }
        }
    }

    @ToolbarContentBuilder
    private func toolbar(_ articles: [Article]) -> some ToolbarContent {
        let item = streamRemoval
        if !scope.isCollection {
            ToolbarItem(placement: .topBarTrailing) {
                MarkReadMenu(articles: articles, offersAgeFilters: scope != .today)
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            Menu(
                item == nil ? "View Options" : "More Options",
                systemImage: item == nil ? "line.3.horizontal.decrease" : "ellipsis"
            ) {
                Picker("Layout", selection: $layout) {
                    ForEach(ListLayout.allCases) { Label($0.title, systemImage: $0.symbol).tag($0) }
                }
                if !scope.isCollection {
                    Toggle("Unread Only", isOn: $unreadOnly)
                }
                if case .feed(let id) = scope, model.library.subscription(id)?.kind == "rss" {
                    Toggle("Download Newsletter Issues", isOn: Binding {
                        model.library.downloadsIssues(id)
                    } set: { model.setDownloadsIssues($0, feed: id) })
                }
                if let id = shortsFeed {
                    Toggle(
                        "Show Shorts",
                        isOn: Binding { model.library.shorts.exceptions.contains(id) } set: { model.setShowsShorts($0, of: id) })
                }
                if scope != .readLater, scope != .recentlyRead {
                    Picker("Order", selection: $oldestFirst) {
                        Text("Newest First").tag(false)
                        Text("Oldest First").tag(true)
                    }
                }
                if scope.favoriteKey != nil {
                    let isFavorite = model.library.favorites.contains(scope)
                    Button(
                        isFavorite ? "Remove from Favorites" : "Add to Favorites",
                        systemImage: isFavorite ? "heart.slash" : "heart"
                    ) {
                        model.toggleFavorite(scope)
                    }
                }
                if let item {
                    Button("\(item.action)…", systemImage: isSingleFeed ? "minus.circle" : "trash", role: .destructive) {
                        removal = item
                    }
                    .disabled(isRemoving)
                }
                if scope == .readLater, !articles.isEmpty {
                    Button("Clear All…", systemImage: "trash", role: .destructive) { confirmsClear = true }
                }
            }
        }
    }

    private var filteredEmptyState: some View {
        ContentUnavailableView {
            Label(unreadOnly ? "No Unread Articles" : "No Articles", systemImage: "tray")
        } description: {
            switch streamFilter {
            case .favorites: Text("Add a feed to Favorites from its menu in Feeds.")
            case .quiet: Text("Quiet feeds publish about once a week or less. You can set a feed to Occasional in Edit Feed.")
            default: Text("Change the posting frequency in Edit Feed or try another filter.")
            }
        } actions: {
            if unreadOnly { Button("Show Read Articles") { unreadOnly = false } }
            Button("Show Latest") { streamFilter = .latest }
        }
    }

    @ViewBuilder
    private var emptyState: some View {
        if !model.isLoaded {
            ProgressView()
        } else {
            switch scope {
            case .readLater:
                ContentUnavailableView(
                    "Nothing Saved", systemImage: "bookmark",
                    description: Text("Swipe an article to the right to keep it here, even offline."))
            case .board:
                ContentUnavailableView(
                    "This Board Is Empty", systemImage: "rectangle.stack",
                    description: Text("Touch and hold an article, then choose Add to Board."))
            case .annotated:
                ContentUnavailableView(
                    "No Notes or Highlights", systemImage: "highlighter",
                    description: Text("Select text in an article to highlight it, or add a note."))
            case .recentlyRead:
                ContentUnavailableView(
                    "Nothing Read Yet", systemImage: "clock", description: Text("Articles you open appear here."))
            case .feed(let id) where model.library.subscription(id)?.error.isEmpty == false:
                ContentUnavailableView(
                    "This Feed Has a Problem", systemImage: "exclamationmark.triangle",
                    description: Text(model.library.subscription(id)?.error ?? ""))
            case .feed(let id) where model.library.isEmptyWithoutShorts(scope, unreadOnly: unreadOnly):
                ContentUnavailableView {
                    Label("Shorts Are Hidden", systemImage: "eye.slash")
                } description: {
                    Text("This channel has only Shorts to show right now.")
                } actions: {
                    Button("Show Shorts") { model.setShowsShorts(true, of: id) }.buttonStyle(.borderedProminent).tint(.deepGreen)
                }
            case .all where streamFilter != .latest, .folder where streamFilter != .latest:
                filteredEmptyState
            case .today, .all, .folder, .feed:
                if unreadOnly {
                    ContentUnavailableView {
                        Label("All Caught Up", systemImage: "checkmark.circle")
                    } description: {
                        Text("There are no unread articles here.")
                    } actions: {
                        Button("Show Read Articles") { unreadOnly = false }.buttonStyle(.borderedProminent).tint(.deepGreen)
                    }
                } else {
                    ContentUnavailableView(
                        "No Articles", systemImage: "tray", description: Text("Pull down to check for new articles."))
                }
            }
        }
    }
}

struct MarkReadMenu: View {
    var articles: [Article]
    var offersAgeFilters: Bool
    @Environment(AppModel.self) private var model

    var body: some View {
        Menu("Mark as Read", systemImage: "checkmark.circle") {
            Button("Mark All as Read", systemImage: "checkmark") { model.markRead(articles) }
            if offersAgeFilters {
                Button("Older Than a Day") { model.markRead(articles, olderThan: .now.addingTimeInterval(-86_400)) }
                Button("Older Than a Week") { model.markRead(articles, olderThan: .now.addingTimeInterval(-604_800)) }
            }
        }
        .disabled(!articles.contains { !$0.isRead })
    }
}

private struct SyncStatus: ViewModifier {
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content.safeAreaInset(edge: .top, spacing: 0) {
            if let error = model.syncError {
                HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Showing saved articles").fontWeight(.semibold)
                        Text(error).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Retry") { Task { await model.sync() } }.disabled(model.isSyncing)
                }
                .font(.footnote)
                .padding(.horizontal)
                .padding(.vertical, 10)
                .background(.bar)
            }
        }
    }
}

private struct UndoBanner: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .safeAreaInset(edge: .bottom) {
                if let undo = model.undo {
                    HStack {
                        Text(undo.message)
                        Spacer()
                        Button("Undo") { model.performUndo() }.fontWeight(.semibold)
                    }
                    .font(.subheadline)
                    .padding()
                    .background(.regularMaterial, in: .rect(cornerRadius: 16))
                    .padding(.horizontal)
                    .padding(.bottom, 8)
                    .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                    .task(id: undo) {
                        AccessibilityNotification.Announcement("\(undo.message). Undo is available.").post()
                        try? await Task.sleep(for: .seconds(8))
                        if !Task.isCancelled, model.undo == undo { model.undo = nil }
                    }
                }
            }
            .animation(.snappy, value: model.undo)
    }
}

extension View {
    func syncStatus() -> some View { modifier(SyncStatus()) }
    func undoBanner() -> some View { modifier(UndoBanner()) }
}

extension Scope {
    /// Names this scope's saved view settings.
    fileprivate var viewKey: String {
        switch self {
        case .today: "today"
        case .all: "all"
        case .readLater: "readLater"
        case .recentlyRead: "recentlyRead"
        case .annotated: "annotated"
        case .feed, .folder, .board: favoriteKey ?? ""
        }
    }
}
