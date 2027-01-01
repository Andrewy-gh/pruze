import FeedCore
import Foundation
import Observation

/// The app's single source of truth. Every change is applied to the local library first,
/// then sent to the server when it can be reached.
@MainActor
@Observable
final class AppModel {
    struct Undo: Equatable {
        var message: String
        /// The articles as they were before the change.
        var articles: [Article]
    }

    private(set) var library = Library() {
        didSet { counts = library.unreadCounts() }
    }
    private(set) var counts = UnreadCounts()
    private(set) var connection: ServerConnection?
    private(set) var isLoaded = false
    private(set) var isSyncing = false
    private(set) var syncError: String?
    private(set) var lastSyncedAt: Date?
    /// How many changes the server refused since the app opened.
    private(set) var refusedChanges = 0
    var undo: Undo?

    let isDemo: Bool
    private let file: LibraryFile
    private var saveTask: Task<Void, Never>?
    private var sendTask: Task<Void, Never>?
    private var loadTask: Task<Void, Never>?
    private var downloadTask: Task<Void, Never>?

    init(connection: ServerConnection?, folder: URL, demo: Library? = nil) {
        self.connection = connection
        file = LibraryFile(folder: folder)
        isDemo = demo != nil
        if let demo {
            library = demo
            isLoaded = true
        }
        let defaults = UserDefaults.standard
        library.shorts = ShortsFilter(
            isOn: defaults.bool(forKey: SettingsKey.hideShorts),
            exceptions: Set(defaults.stringArray(forKey: SettingsKey.showShortsFeeds) ?? []))
        counts = library.unreadCounts()
    }

    static func launch() -> AppModel {
        #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-demo") {
                return AppModel(connection: nil, folder: .temporaryDirectory.appending(path: "demo"), demo: DemoData.library)
            }
        #endif
        let address = UserDefaults.standard.string(forKey: SettingsKey.serverAddress) ?? ""
        return AppModel(
            connection: ServerConnection(address: address, token: TokenStore.load()),
            folder: .applicationSupportDirectory.appending(path: "Library"))
    }

    var client: FeedClient? { connection.map { FeedClient(connection: $0) } }
    var needsSetup: Bool { connection == nil && !isDemo }

    func start() async {
        if !isLoaded, loadTask == nil {
            loadTask = Task {
                if var saved = await file.load() {
                    saved.shorts = library.shorts
                    library = saved
                }
                isLoaded = true
            }
        }
        await loadTask?.value
        await sync()
    }

    // MARK: Connection

    /// Saves the connection only after the server has accepted it.
    func connect(to connection: ServerConnection) async throws {
        let response = try await FeedClient(connection: connection).sync(epoch: "", cursor: 0)
        guard TokenStore.save(connection.token) else {
            throw FeedError.server("The access token couldn’t be saved to the Keychain.")
        }
        UserDefaults.standard.set(connection.url.absoluteString, forKey: SettingsKey.serverAddress)
        library.leavePendingBehind(for: response, sameAddress: self.connection?.url == connection.url)
        cancelIssueLoads()
        self.connection = connection
        isLoaded = true
        library.merge(response)
        syncError = nil
        await saveNow()
        Task { await sync() }
    }

    /// Forgets the server and everything stored on this device. The server keeps its copy.
    func disconnect() async {
        saveTask?.cancel()
        sendTask?.cancel()
        downloadTask?.cancel()
        cancelIssueLoads()
        TokenStore.save("")
        UserDefaults.standard.removeObject(forKey: SettingsKey.serverAddress)
        connection = nil
        let shorts = library.shorts
        library = Library()
        library.shorts = shorts
        undo = nil
        await file.erase()
    }

    // MARK: Sync

    #if DEBUG
        var demoDidBackground = false
    #endif

    func sync() async {
        #if DEBUG
            if isDemo, ProcessInfo.processInfo.arguments.contains("-demoPassiveSync"), let first = article("a0") {
                var update = DemoData.incrementalUpdate(for: first, in: library)
                if demoDidBackground { update.articles[0].title = "The second draft after resume" }
                library.merge(update)
            }
        #endif
        guard isLoaded, !isSyncing, let client else { return }
        isSyncing = true
        defer { finishSync() }
        do {
            try await exchange(with: client)
            startDownloads()
        } catch is CancellationError {
            // The view that asked went away; the next sync picks up where this one stopped.
        } catch {
            syncError = error.localizedDescription
        }
    }

    /// Pull to refresh: asks the server to fetch feeds and shows articles as they arrive.
    /// With `feeds`, only those are fetched, however recently they were tried.
    func refresh(feeds: [String]? = nil) async {
        guard let client, !isSyncing else { return }
        isSyncing = true
        defer { finishSync() }
        do {
            try await client.refresh(feeds: feeds)
            var preferences = FullTextPreferenceSync()
            // Hundreds of feeds can take a while, so stop waiting after a minute.
            for _ in 0..<30 {
                let stillRefreshing = try await exchange(with: client, preferences: &preferences)
                if !stillRefreshing { break }
                try await Task.sleep(for: .seconds(2))
            }
            startDownloads()
        } catch is CancellationError {
        } catch {
            syncError = error.localizedDescription
        }
    }

    private func finishSync() {
        isSyncing = false
        // Actions taken during the last exchange were not part of it.
        if syncError == nil, library.pendingChangeCount > 0 { scheduleSend() }
    }

    /// Sends local actions, then receives changes.
    private func exchange(with client: FeedClient) async throws {
        var preferences = FullTextPreferenceSync()
        _ = try await exchange(with: client, preferences: &preferences)
    }

    private func exchange(with client: FeedClient, preferences: inout FullTextPreferenceSync) async throws -> Bool {
        var anyRefused = false
        while !library.pending.isEmpty {
            let batch = Array(library.pending.prefix(500))
            let refused = try await client.send(batch)
            library.confirm(batch)
            refusedChanges += refused.count
            anyRefused = anyRefused || !refused.isEmpty
        }
        // Preferences are PATCHes, not article actions. A feed may no longer exist,
        // so allow sync to remove it even when its PATCH was rejected.
        for (id, enabled) in library.pendingFullText {
            guard connection == client.connection else { throw CancellationError() }
            let accepted = try await preferences.send(enabled, for: id, using: client)
            try Task.checkCancellation()
            guard connection == client.connection else { throw CancellationError() }
            if accepted { library.confirmFullText(enabled, for: id) }
        }
        // A refused change was already shown here, so start over from what the server holds.
        let response = try await client.sync(epoch: library.epoch, cursor: anyRefused ? 0 : library.cursor)
        guard connection == client.connection else { throw CancellationError() }
        try Task.checkCancellation()
        // A merged library is ready for offline downloads even with a queued PATCH.
        let warning = preferences.merge(response, into: &library)
        syncError = warning?.localizedDescription
        lastSyncedAt = .now
        scheduleSave()
        return response.refreshing
    }

    /// Text saved so far is kept, so restarting for a newer list loses nothing.
    private func startDownloads() {
        downloadTask?.cancel()
        downloadTask = Task { await downloadForOffline() }
    }

    /// Waits for article text, for callers that iOS suspends as soon as they return.
    func finishDownloads() async {
        guard let downloadTask else { return }
        await withTaskCancellationHandler {
            await downloadTask.value
        } onCancel: {
            downloadTask.cancel()
        }
    }

    private func downloadForOffline() async {
        guard let client else { return }
        await file.removeContent(except: Set(library.articles.keys))
        let candidates = library.offlineCandidates()
        let epoch = library.epoch
        async let ordinary: Void = file.download(candidates) { try await client.content(of: $0) }
        issueFailures = issueFailures.filter { $0.value > Date.now.addingTimeInterval(-3600) }
        for article in library.issueCandidates(excluding: Set(issueFailures.keys)) {
            guard !Task.isCancelled, client.connection == connection else { return }
            await loadIssue(article)
        }
        await ordinary
        guard !Task.isCancelled, client.connection == connection, epoch == library.epoch else { return }
        await file.downloadFullText(candidates, epoch: epoch) { try await client.cachedFullText(of: $0) }
    }

    private(set) var loadingIssues: Set<String> = []
    private(set) var issueFailures: [String: Date] = [:]
    private var issueGeneration = UUID()

    private func cancelIssueLoads() {
        issueGeneration = UUID()
        loadingIssues = []
        issueFailures = [:]
    }

    func setDownloadsIssues(_ enabled: Bool, feed: String) {
        library.setDownloadsIssues(enabled, feed: feed)
        scheduleSave()
        startDownloads()
    }

    func loadIssue(_ article: Article, retry: Bool = false) async {
        let id = article.id
        guard let client, library.downloadsIssues(article.subscriptionId),
            retry || library.newsletterIssue(id) == nil,
            loadingIssues.insert(id).inserted else { return }
        let generation = issueGeneration
        let epoch = library.epoch
        defer {
            if generation == issueGeneration { loadingIssues.remove(id) }
        }
        do {
            let issue = try await client.newsletterIssue(of: article)
            guard generation == issueGeneration, epoch == library.epoch else { return }
            // Keep a previously complete issue if the publisher now yields a partial page.
            if !issue.partial || library.newsletterIssue(id)?.partial != false {
                library.storeIssue(issue, for: article)
                issueFailures[id] = nil
            } else {
                issueFailures[id] = .now
            }
            await saveNow()
        } catch is CancellationError {
        } catch {
            if generation == issueGeneration { issueFailures[id] = .now }
        }
    }

    func toggleNewsletterSave(_ story: NewsletterStory) {
        library.toggleNewsletterSave(story)
        scheduleSave()
    }

    func openedNewsletterStory(_ story: NewsletterStory) {
        library.openedNewsletterStory(story)
        scheduleSave()
    }

    func cachedFeedText(_ id: String) async -> String? {
        await file.content(of: id)?.html
    }

    func setAlwaysFetchFullText(_ enabled: Bool, for id: String) {
        library.setAlwaysFetchFullText(enabled, for: id)
        scheduleSave()
        scheduleSend()
    }

    var supportsFullText: Bool {
        #if DEBUG
            if isDemo { return ProcessInfo.processInfo.arguments.contains("-demo-full-text") }
        #endif
        return client != nil
    }

    func savedFullText(of article: Article) async -> FullText? {
        guard !isDemo else { return nil }
        return await file.fullText(of: article, epoch: library.epoch)
    }

    func fullText(of article: Article, cacheOnly: Bool, refresh: Bool) async throws -> (text: FullText, savedOffline: Bool) {
        #if DEBUG
            if isDemo && supportsFullText {
                if refresh { throw FeedError.server("The publisher is offline.") }
                return (FullText(html: "<p>The rest of the story</p>" + DemoData.content, version: "demo", extractedAt: 1), true)
            }
        #endif
        guard let client else { throw FeedError.unreachable }
        let epoch = library.epoch
        let text: FullText
        if cacheOnly {
            text = try await client.cachedFullText(of: article.id)
        } else {
            text = try await client.loadFullText(of: article.id, refresh: refresh)
        }
        try Task.checkCancellation()
        guard connection == client.connection, epoch == library.epoch,
            library.articles[article.id]?.link == article.link else { throw CancellationError() }
        let result = try await file.fullTextForReading(text, of: article, epoch: epoch)
        try Task.checkCancellation()
        guard connection == client.connection, epoch == library.epoch,
            library.articles[article.id]?.link == article.link else { throw CancellationError() }
        return result
    }

    func content(of articleId: String) async throws -> String {
        #if DEBUG
            if isDemo { return DemoData.content }
        #endif
        let version = article(articleId)?.contentVersion
        let saved = await file.content(of: articleId)
        if let saved, saved.version == version { return saved.html }
        do {
            guard let client else { throw FeedError.unreachable }
            let html = try await client.content(of: articleId)
            await file.saveContent(SavedContent(html: html, version: version), of: articleId)
            return html
        } catch {
            // An older copy of the text is better than none.
            if let saved, !(error is CancellationError) { return saved.html }
            throw error
        }
    }

    func saveNow() async {
        guard isLoaded, !isDemo, connection != nil else { return }
        saveTask?.cancel()
        try? await file.save(library)
    }

    private func scheduleSave() {
        saveTask?.cancel()
        saveTask = Task {
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled else { return }
            await saveNow()
        }
    }

    // MARK: Settings

    func setHidesShorts(_ hides: Bool) {
        UserDefaults.standard.set(hides, forKey: SettingsKey.hideShorts)
        library.shorts.isOn = hides
    }

    /// Lists a feed's Shorts even while they are hidden everywhere else.
    func setShowsShorts(_ shows: Bool, of feedId: String) {
        if shows { library.shorts.exceptions.insert(feedId) } else { library.shorts.exceptions.remove(feedId) }
        UserDefaults.standard.set(library.shorts.exceptions.sorted(), forKey: SettingsKey.showShortsFeeds)
    }

    // MARK: Actions

    private func perform(_ actions: [SyncAction]) {
        guard !actions.isEmpty else { return }
        library.perform(actions)
        scheduleSave()
        scheduleSend()
    }

    private func scheduleSend() {
        sendTask?.cancel()
        sendTask = Task {
            // Group quick successive actions into one request.
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            await sync()
        }
    }

    func article(_ id: String) -> Article? { library.articles[id] }

    func setRead(_ value: Bool, _ id: String) {
        guard let article = article(id), article.isRead != value else { return }
        perform([.read(id, value)])
    }

    func toggleSaved(_ id: String) {
        guard let article = article(id) else { return }
        perform([.saved(id, !article.isSaved)])
        #if DEBUG
            if isDemo, !article.isSaved, ProcessInfo.processInfo.arguments.contains("-demoIncrementalSync") {
                let update = DemoData.incrementalUpdate(for: article, in: library)
                library.merge(update)
            }
        #endif
    }

    /// Marks unread articles read and offers to undo it.
    func markRead(_ articles: [Article], olderThan cutoff: Date? = nil) {
        let limit = cutoff?.milliseconds ?? .max
        let unread = articles.compactMap { article($0.id) }.filter { !$0.isRead && $0.timestamp < limit }
        guard !unread.isEmpty else { return }
        perform(unread.map { .read($0.id, true) })
        undo = Undo(
            message: unread.count == 1 ? "1 article marked read" : "\(unread.count) articles marked read", articles: unread)
    }

    func performUndo() {
        guard let undo else { return }
        perform(undo.articles.map { .restoreUnread($0) })
        self.undo = nil
    }

    func separateStory(_ id: String) {
        library.separateStory(id)
        scheduleSave()
    }

    func setNote(_ text: String, _ id: String) { perform([.note(id, text)]) }

    func setBoard(_ board: String, _ id: String, included: Bool) {
        perform([.boardItem(id, board: board, included)])
    }

    /// Creates a board and returns its id, or nil when the title is blank.
    @discardableResult
    func createBoard(_ title: String) -> String? {
        let id = UUID().uuidString
        guard let action = SyncAction.board(id, title: title) else { return nil }
        perform([action])
        return id
    }

    func renameBoard(_ id: String, _ title: String) {
        guard let action = SyncAction.board(id, title: title) else { return }
        perform([action])
    }

    func deleteBoard(_ id: String) { perform([.deleteBoard(id)]) }

    func addHighlight(_ passage: String, _ id: String) {
        let passage = passage.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !passage.isEmpty, let article = article(id), !article.highlights.contains(passage) else { return }
        perform([.highlights(id, article.highlights + [passage])])
    }

    func removeHighlight(_ passage: String, _ id: String) {
        guard let article = article(id) else { return }
        perform([.highlights(id, article.highlights.filter { $0 != passage })])
    }

    func setBandOverride(_ band: FeedBand?, for id: String) {
        guard library.bandOverride(for: id) != band else { return }
        library.setBandOverride(band, for: id)
        scheduleSave()
    }

    func toggleFavorite(_ scope: Scope) {
        let favorites = library.favorites
        perform([.favorites(favorites.contains(scope) ? favorites.filter { $0 != scope } : favorites + [scope])])
    }

    /// Removes the articles the user was shown from Read Later. They stay in their feeds.
    func removeFromReadLater(_ ids: [String]) {
        perform(ids.map { .saved($0, false) })
    }

    // MARK: Subscriptions

    /// Subscription changes need the server, since only it fetches feeds.
    func editSubscriptions(_ change: @MainActor (FeedClient) async throws -> Void) async throws {
        guard let client else { throw FeedError.unreachable }
        try await change(client)
        // The change is made even if this sync fails; the error then shows as a sync problem.
        do { try await exchange(with: client) } catch { syncError = error.localizedDescription }
    }
}
