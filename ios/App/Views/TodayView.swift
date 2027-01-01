import FeedCore
import SwiftUI

/// The last day's articles, a few from each folder, so one busy feed can't bury the rest.
struct TodayView: View {
    private static let perFolder = 4
    /// Returning after this long starts a new visit, so the list is rebuilt.
    private static let newVisit: TimeInterval = 30 * 60

    @Environment(AppModel.self) private var model
    @AppStorage(SettingsKey.layout) private var layout = ListLayout.magazine
    @Environment(\.scenePhase) private var scenePhase
    @State private var sections: [Section]?
    @State private var snapshotRevision: UUID?
    @State private var snapshotFolders: [String: String] = [:]
    @State private var snapshotShorts: ShortsFilter?
    /// Unread articles when the list was built, shown or not.
    @State private var known: Set<String> = []
    @State private var newCount = 0
    @State private var leftAt: Date?

    struct Section: Identifiable, Equatable {
        var folder: String
        var shown: [String]
        var total: Int
        var id: String { folder }
    }

    var body: some View {
        let sections = sections ?? makeSections()
        let ids = sections.flatMap(\.shown)
        List {
            if newCount > 0, !sections.isEmpty {
                Button("Show \(newCount) New", systemImage: "arrow.up") { reload() }
                    .frame(maxWidth: .infinity)
            }
            ForEach(sections) { section in
                SwiftUI.Section {
                    ForEach(section.shown.compactMap(model.article)) { article in
                        ArticleLink(article: article, ids: ids, layout: layout)
                    }
                    if section.total > section.shown.count {
                        NavigationLink("All in \(section.folder)", value: Scope.folder(section.folder))
                            .font(.subheadline)
                            .foregroundStyle(.tint)
                    }
                } header: {
                    Text(section.folder).font(.title3.bold()).foregroundStyle(Color.primary).textCase(nil)
                }
            }
            if !sections.isEmpty {
                NavigationLink("Everything from Today", value: Scope.today).fontWeight(.semibold)
            }
        }
        .listStyle(.plain)
        .overlay { if sections.isEmpty { emptyState } }
        .refreshable {
            await model.refresh()
            reload()
        }
        .navigationTitle("Today")
        .toolbar {
            let shown = ids.compactMap(model.article).filter { !$0.isRead }
            let all = unread
            Menu("Mark as Read", systemImage: "checkmark.circle") {
                Button("Mark Shown as Read (\(shown.count))") { model.markRead(shown) }
                    .disabled(shown.isEmpty)
                Button("Mark All Today as Read (\(all.count))") { model.markRead(all) }
                    .disabled(all.isEmpty)
            }
            .disabled(shown.isEmpty && all.isEmpty)
        }
        .syncStatus()
        .undoBanner()
        .onAppear { reconcileSnapshot() }
        .onChange(of: model.library.cursor) { reconcileSnapshot() }
        .onChange(of: model.library.streamRevision) { reload() }
        .onChange(of: model.library.primaryFolderByFeed) { reload() }
        .onChange(of: model.library.shorts) { reload() }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .background: leftAt = .now
            case .active:
                if let leftAt, Date.now.timeIntervalSince(leftAt) > Self.newVisit { reload() }
                leftAt = nil
            default: break
            }
        }
    }

    private var unread: [Article] { model.library.articles(in: .today, unreadOnly: true) }

    // Returning from a tab or reader keeps the same rows, even after marking them read.
    // Check for library resets and filter changes that happened while Today was hidden.
    private func reconcileSnapshot() {
        if sections?.isEmpty != false || snapshotRevision != model.library.streamRevision
            || snapshotShorts != model.library.shorts || snapshotFolders != model.library.primaryFolderByFeed
        {
            reload()
        } else {
            newCount = Set(unread.map(\.id)).subtracting(known).count
        }
    }

    private func reload() {
        sections = makeSections()
        snapshotRevision = model.library.streamRevision
        snapshotFolders = model.library.primaryFolderByFeed
        snapshotShorts = model.library.shorts
        known = Set(unread.map(\.id))
        newCount = 0
    }

    private func makeSections() -> [Section] {
        let articles = unread
        let folders = model.library.primaryFolderByFeed
        let grouped = Dictionary(grouping: articles) { folders[$0.subscriptionId] ?? "" }
        return model.library.folders.compactMap { folder in
            guard let found = grouped[folder.title] else { return nil }
            return Section(folder: folder.title, shown: Self.varied(found).map(\.id), total: found.count)
        }
    }

    /// Takes the newest article from each feed before a second one from any feed.
    private static func varied(_ articles: [Article]) -> [Article] {
        var seen: [String: Int] = [:]
        let ranked = articles.enumerated().map { index, article in
            defer { seen[article.subscriptionId, default: 0] += 1 }
            return (round: seen[article.subscriptionId, default: 0], index: index, article: article)
        }
        return ranked.sorted { ($0.round, $0.index) < ($1.round, $1.index) }.prefix(perFolder).map(\.article)
    }

    @ViewBuilder
    private var emptyState: some View {
        if !model.isLoaded || (model.isSyncing && model.library.articles.isEmpty) {
            ProgressView("Getting your articles")
        } else {
            ContentUnavailableView {
                Label("You’re Up to Date", systemImage: "checkmark.circle")
            } description: {
                Text("No unread articles from the last day.")
            } actions: {
                NavigationLink("All Articles", value: Scope.all).buttonStyle(.borderedProminent).tint(.deepGreen)
            }
        }
    }
}
