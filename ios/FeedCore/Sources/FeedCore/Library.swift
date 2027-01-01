import Foundation

/// A place the user can browse.
public enum Scope: Hashable, Codable, Sendable {
    case today
    case all
    case folder(String)
    case feed(String)
    case board(String)
    case readLater
    case recentlyRead
    case annotated

    /// Collections the user built. The unread and Shorts filters do not apply to them.
    public var isCollection: Bool {
        switch self {
        case .board, .readLater, .recentlyRead, .annotated: true
        case .today, .all, .folder, .feed: false
        }
    }

    /// The Main Feed excludes Backfill.
    public var isMainFeed: Bool { self == .today || self == .all }

    /// How the server stores this scope as a favorite. Only things the user added can be one.
    public var favoriteKey: String? {
        switch self {
        case .feed(let id): "feed:\(id)"
        case .folder(let title): "folder:\(title)"
        case .board(let id): "board:\(id)"
        case .today, .all, .readLater, .recentlyRead, .annotated: nil
        }
    }

    public init?(favoriteKey: String) {
        let parts = favoriteKey.split(separator: ":", maxSplits: 1).map(String.init)
        guard parts.count == 2 else { return nil }
        switch parts[0] {
        case "feed": self = .feed(parts[1])
        case "folder": self = .folder(parts[1])
        case "board": self = .board(parts[1])
        default: return nil
        }
    }
}

public struct FolderGroup: Hashable, Identifiable, Sendable {
    public var title: String
    public var feeds: [Subscription]
    public var id: String { title }
}

public struct UnreadCounts: Equatable, Sendable {
    public var total = 0
    public var today = 0
    public var byFeed: [String: Int] = [:]
    public var byFolder: [String: Int] = [:]

    public init() {}

    public func count(for scope: Scope) -> Int {
        switch scope {
        case .today: today
        case .all: total
        case .folder(let title): byFolder[title] ?? 0
        case .feed(let id): byFeed[id] ?? 0
        case .board, .readLater, .recentlyRead, .annotated: 0
        }
    }
}

/// Everything the app knows, kept on the device so reading works offline.
public struct Library: Codable, Sendable {
    public private(set) var epoch = ""
    public private(set) var cursor = 0
    public private(set) var lastRefreshAt: Milliseconds = 0
    public private(set) var subscriptions: [Subscription] = []
    public private(set) var boards: [Board] = []
    private var favoriteKeys: [String] = []
    public private(set) var articles: [String: Article] = [:]
    /// Actions the server has not confirmed yet, oldest first.
    public private(set) var pending: [SyncAction] = []

    // Optional so libraries saved before these preferences still decode.
    private var fullTextEdits: [String: Bool]?
    public var pendingChangeCount: Int { pending.count + pendingFullText.count }
    public var pendingFullText: [String: Bool] { fullTextEdits ?? [:] }

    /// Not saved with the library: the app sets it from the user's settings.
    public var shorts = ShortsFilter()

    /// Invalidate frozen stream rows even when a full snapshot reuses the cursor.
    public private(set) var streamRevision = UUID()
    var cachedStories: StoryIndex?
    var separatedLinks: Set<String>?
    var newsletters: Newsletters?

    // Preserve each source's own state underneath the shared display value so
    // that a later undo cannot be outvoted by a copy of the original read.
    private struct SourceRead: Codable, Sendable {
        let isRead: Bool
        let at: Milliseconds
    }
    private var sourceReads: [String: SourceRead]?
    private struct InheritedRead: Codable, Sendable {
        let sourceID: String
        let at: Milliseconds
        let link: String
    }
    private var inheritedReads: [String: InheritedRead]?

    private mutating func restoreSourceReads() {
        for (id, state) in sourceReads ?? [:] {
            articles[id]?.isRead = state.isRead
            articles[id]?.readAt = state.at
        }
        sourceReads = nil
    }

    public mutating func separateStory(_ id: String) {
        guard let article = articles[id], let link = LinkIdentity(article.link) else { return }
        if separatedLinks == nil { separatedLinks = [] }
        separatedLinks?.insert(link.value)
        streamRevision = UUID()
        restoreSourceReads()
        for (member, read) in inheritedReads ?? [:] where LinkIdentity(read.link) == link {
            articles[member]?.isRead = false
            articles[member]?.readAt = 0
            inheritedReads?[member] = nil
        }
        rebuildStories()
    }

    var histories: [String: FeedHistory]?
    var protectedUnread: Set<String>?

    private enum CodingKeys: String, CodingKey {
        case epoch, cursor, lastRefreshAt, subscriptions, boards, favoriteKeys, articles, pending, histories, protectedUnread, separatedLinks, sourceReads, inheritedReads
        case newsletters, fullTextEdits
    }

    public static let articleLimit = 5000
    static let todayWindow: TimeInterval = 24 * 60 * 60
    static let unreadWindow: TimeInterval = 30 * 24 * 60 * 60

    public init() {}

    // MARK: Changes

    /// Applies an action now and queues it for the server.
    public mutating func perform(_ actions: [SyncAction]) {
        var processed: [String: SyncAction] = [:]
        for action in actions {
            guard action.kind == .read || action.kind == .readCleared,
                let id = action.articleId, let members = storyIndex.members[id]
            else {
                apply(action)
                pending.append(action)
                continue
            }
            let key = members[0]
            if let last = processed[key], last.kind == action.kind, last.value == action.value { continue }
            processed[key] = action
            for member in members {
                var copy = action
                if member != id {
                    copy.articleId = member
                    copy.id = UUID().uuidString
                }
                apply(copy)
                pending.append(copy)
            }
        }
    }

    public mutating func confirm(_ sent: [SyncAction]) {
        let ids = Set(sent.map(\.id))
        pending.removeAll { ids.contains($0.id) }
    }

    public mutating func setAlwaysFetchFullText(_ enabled: Bool, for id: String) {
        guard let index = subscriptions.firstIndex(where: { $0.id == id }) else { return }
        subscriptions[index].alwaysFetchFullText = enabled
        if fullTextEdits == nil { fullTextEdits = [:] }
        fullTextEdits?[id] = enabled
    }

    public mutating func confirmFullText(_ sent: Bool, for id: String) {
        // Do not clear an edit made while the PATCH was in flight.
        if fullTextEdits?[id] == sent { fullTextEdits?[id] = nil }
    }

    /// Drops unsent actions when `response` comes from a different server than this library. The
    /// same server at a new address has the same epoch, and a rebuilt one keeps its address.
    public mutating func leavePendingBehind(for response: SyncResponse, sameAddress: Bool) {
        if !sameAddress, !epoch.isEmpty, response.epoch != epoch {
            pending = []
            fullTextEdits = nil
            separatedLinks = nil
            newsletters = nil
            histories = nil
            protectedUnread = nil
        }
    }

    public mutating func merge(_ response: SyncResponse, now: Date = .now) {
        restoreSourceReads()
        let origins = inheritedReads ?? [:]
        let previous = response.reset && response.epoch == epoch ? articles : [:]
        // Inheritance only applies to a copy with no direct read decision.
        for (id, _) in inheritedReads ?? [:] {
            articles[id]?.isRead = false
            articles[id]?.readAt = 0
        }
        if epoch != response.epoch { inheritedReads = nil }
        if response.reset {
            streamRevision = UUID()
            // Initial snapshots are capped. Returned rows below still replace local state.
            let followed = Set(response.subscriptions.map(\.id))
            let protected = protectedUnread ?? []
            articles = articles.filter { id, article in
                protected.contains(id) && article.countsAsUnread && followed.contains(article.subscriptionId)
            }
        }
        epoch = response.epoch
        cursor = response.cursor
        lastRefreshAt = response.lastRefreshAt
        subscriptions = response.subscriptions
        if !pendingFullText.isEmpty {
            let edits = pendingFullText
            fullTextEdits = nil
            for (id, enabled) in edits { setAlwaysFetchFullText(enabled, for: id) }
        }
        boards = response.boards
        favoriteKeys = response.favorites
        for article in response.articles { articles[article.id] = article }
        // A replacement may be returned unchanged through several capped snapshots.
        // Stop inheriting once the original returns or a direct decision arrives.
        for (id, read) in inheritedReads ?? [:] {
            guard let article = articles[id], article.link == read.link,
                articles[read.sourceID] == nil, article.readAt == 0
            else {
                inheritedReads?[id] = nil
                continue
            }
            articles[id]?.isRead = true
            articles[id]?.readAt = read.at
        }
        if !previous.isEmpty { inheritOmittedReads(from: previous, origins: origins) }
        // Renaming a feed changes the subscription, not each of its articles.
        let titles = Dictionary(subscriptions.map { ($0.id, $0.title) }, uniquingKeysWith: { first, _ in first })
        for (id, article) in articles {
            guard let title = titles[article.subscriptionId], title != article.feedTitle else { continue }
            articles[id]?.feedTitle = title
        }
        // The response may predate actions taken while it was in flight.
        for action in pending { apply(action) }
        updateHistory(now: now)
        prune(now: now)
        pruneNewsletters()
        rebuildStories()
    }

    // A capped snapshot can replace every known copy with a new syndication.
    // Match against the union temporarily, without resurrecting omitted records.
    private mutating func inheritOmittedReads(from previous: [String: Article], origins: [String: InheritedRead]) {
        var combined = self
        combined.articles.merge(previous) { current, _ in current }
        let index = StoryIndex(combined)
        for (id, members) in index.members where members.first == id {
            let current = members.compactMap { articles[$0] }
            guard !current.isEmpty, current.allSatisfy({ $0.readAt == 0 }),
                let prior = members.compactMap({ previous[$0] }).max(by: { $0.readAt < $1.readAt }),
                prior.isRead, articles[prior.id] == nil
            else { continue }
            // Never transfer a projected read back to the source that just cleared it.
            let sourceID = origins[prior.id]?.sourceID ?? prior.id
            guard articles[sourceID] == nil else { continue }
            for article in current {
                articles[article.id]?.isRead = true
                articles[article.id]?.readAt = prior.readAt
                if inheritedReads == nil { inheritedReads = [:] }
                inheritedReads?[article.id] = InheritedRead(sourceID: sourceID, at: prior.readAt, link: article.link)
            }
        }
    }

    mutating func rebuildStories() {
        restoreSourceReads()
        let index = StoryIndex(self)
        cachedStories = index
        // Pending actions already apply to their own rows. Prefer the most recent
        // queued decision, including an undo with a zero timestamp, for display only.
        var pendingSource: [String: Article] = [:]
        for action in pending where action.kind == .read || action.kind == .readCleared {
            guard let id = action.articleId, let first = index.members[id]?.first else { continue }
            pendingSource[first] = articles[id]
        }
        // Project the latest explicit read decision onto newly discovered copies locally.
        // Do not enqueue synthetic edits on every sync or overwrite notes and saves.
        for (id, members) in index.members where members.first == id {
            guard let latest = pendingSource[id] ?? members.compactMap({ articles[$0] }).max(by: {
                ($0.readAt, $0.id) < ($1.readAt, $1.id)
            }) else { continue }
            for member in members {
                guard let original = articles[member],
                    original.isRead != latest.isRead || original.readAt != latest.readAt else { continue }
                if sourceReads == nil { sourceReads = [:] }
                sourceReads?[member] = SourceRead(isRead: original.isRead, at: original.readAt)
                articles[member]?.isRead = latest.isRead
                articles[member]?.readAt = latest.readAt
            }
        }
    }

    /// Above `limit` ordinary articles, drops the oldest that are not waiting to be read, then the
    /// oldest unread ones past the unread window. Unread articles that are recent, or that the user
    /// returned to unread, stay even above the limit.
    mutating func prune(limit: Int = Self.articleLimit, now: Date = .now) {
        let followed = Set(subscriptions.map(\.id))
        articles = articles.filter { $0.value.isKept || followed.contains($0.value.subscriptionId) }
        let ordinary = articles.values.filter { !$0.isKept }
        guard ordinary.count > limit else { return }
        let cutoff = now.addingTimeInterval(-Self.unreadWindow).milliseconds
        let protected = protectedUnread ?? []
        let isWaiting = { (article: Article) in
            article.countsAsUnread && (article.timestamp >= cutoff || article.readAt > 0 || protected.contains(article.id))
        }
        let waiting = ordinary.filter(isWaiting).count
        let rest = ordinary.filter { !isWaiting($0) }
            .sorted { ($0.countsAsUnread ? 1 : 0, $0.timestamp, $0.id) > ($1.countsAsUnread ? 1 : 0, $1.timestamp, $1.id) }
        for article in rest.dropFirst(max(0, limit - waiting)) { articles[article.id] = nil }
    }

    private mutating func apply(_ action: SyncAction) {
        if let id = action.articleId, action.kind == .read || action.kind == .readCleared {
            sourceReads?[id] = nil
            inheritedReads?[id] = nil
        }
        switch action.kind {
        case .read:
            guard let id = action.articleId, let value = action.value else { return }
            articles[id]?.isRead = value
            articles[id]?.readAt = action.at
        case .readCleared:
            guard let id = action.articleId else { return }
            articles[id]?.isRead = false
            articles[id]?.readAt = 0
        case .saved:
            guard let id = action.articleId, let value = action.value else { return }
            articles[id]?.isSaved = value
            articles[id]?.savedAt = action.at
        case .note:
            guard let id = action.articleId, let text = action.text else { return }
            articles[id]?.note = text
        case .boardItem:
            guard let id = action.articleId, let board = action.boardId, let value = action.value else { return }
            articles[id]?.boardIds.removeAll { $0 == board }
            if value { articles[id]?.boardIds.append(board) }
        case .board:
            guard let id = action.boardId, let title = action.title else { return }
            boards.removeAll { $0.id == id }
            boards.append(Board(id: id, title: title))
            boards.sort { $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending }
        case .boardDeleted:
            guard let board = action.boardId else { return }
            boards.removeAll { $0.id == board }
            for id in articles.keys where articles[id]?.boardIds.contains(board) == true {
                articles[id]?.boardIds.removeAll { $0 == board }
            }
        case .highlights:
            guard let id = action.articleId else { return }
            articles[id]?.highlights = action.phrases ?? []
        case .favorites:
            favoriteKeys = action.phrases ?? []
        }
    }

    // MARK: Queries

    public func subscription(_ id: String) -> Subscription? {
        subscriptions.first { $0.id == id }
    }

    /// Pinned scopes that still exist, in the order the user added them.
    public var favorites: [Scope] {
        let folders = Set(subscriptions.flatMap(\.folders))
        return favoriteKeys.compactMap(Scope.init(favoriteKey:)).filter { scope in
            switch scope {
            case .feed(let id): subscription(id) != nil
            case .folder(let title): folders.contains(title)
            case .board(let id): boards.contains { $0.id == id }
            default: false
            }
        }
    }

    /// Folders in the order the user's subscriptions list them.
    /// Today previews each feed under its first folder, including after subscription edits.
    public var primaryFolderByFeed: [String: String] {
        Dictionary(subscriptions.map { ($0.id, $0.folder) }, uniquingKeysWith: { first, _ in first })
    }

    public var folders: [FolderGroup] {
        var order: [String] = []
        var feeds: [String: [Subscription]] = [:]
        for subscription in subscriptions {
            for folder in subscription.folders {
                if feeds[folder] == nil { order.append(folder) }
                feeds[folder, default: []].append(subscription)
            }
        }
        return order.map { FolderGroup(title: $0, feeds: feeds[$0] ?? []) }
    }

    public func title(of scope: Scope) -> String {
        switch scope {
        case .today: "Today"
        case .all: "All Articles"
        case .folder(let title): title
        case .feed(let id): subscription(id)?.title ?? "Feed"
        case .board(let id): boards.first { $0.id == id }?.title ?? "Board"
        case .readLater: "Read Later"
        case .recentlyRead: "Recently Read"
        case .annotated: "Annotated"
        }
    }

    public func articles(
        in scope: Scope, unreadOnly: Bool = false, oldestFirst: Bool = false, streamFilter: StreamFilter = .latest, now: Date = .now
    ) -> [Article] {
        switch scope {
        case .all, .folder:
            return stories(in: scope, unreadOnly: unreadOnly, oldestFirst: oldestFirst, streamFilter: streamFilter, now: now).map(\.article)
        default: break
        }
        let included = streamFilter == .latest ? nil : feedIDs(matching: streamFilter, now: now)
        let matchesScope = filter(for: scope, unreadOnly: unreadOnly, now: now)
        let matches = articles.values.filter { matchesScope($0) && included?.contains($0.subscriptionId) != false }
        switch scope {
        case .readLater:
            return matches.sorted { ($0.savedAt, $0.id) > ($1.savedAt, $1.id) }
        case .recentlyRead:
            return matches.sorted { ($0.readAt, $0.id) > ($1.readAt, $1.id) }
        case .today, .all, .folder, .feed, .board, .annotated:
            let sorted = matches.sorted(by: Self.newestFirst)
            return oldestFirst ? sorted.reversed() : sorted
        }
    }

    func filter(for scope: Scope, unreadOnly: Bool, now: Date) -> (Article) -> Bool {
        let inScope: (Article) -> Bool
        switch scope {
        case .today:
            let start = now.addingTimeInterval(-Self.todayWindow).milliseconds
            inScope = { $0.timestamp >= start && !$0.isBackfill }
        case .all:
            inScope = { !$0.isBackfill }
        case .folder(let title):
            let feeds = Set(subscriptions.filter { $0.folders.contains(title) }.map(\.id))
            inScope = { feeds.contains($0.subscriptionId) }
        case .feed(let id):
            inScope = { $0.subscriptionId == id }
        case .board(let id):
            return { $0.boardIds.contains(id) }
        case .readLater:
            return { $0.isSaved }
        case .recentlyRead:
            return { $0.isRead }
        case .annotated:
            return { $0.isAnnotated }
        }
        let followed = Set(subscriptions.map(\.id))
        let unread = unreadTest(now: now)
        return { [shorts] article in
            inScope(article) && followed.contains(article.subscriptionId) && (!unreadOnly || unread(article))
                && !shorts.hides(article)
        }
    }

    /// Unread articles stop counting after 30 days so a busy feed can't grow without end. Feeds
    /// marked as favorites, protected quiet posts, and articles the user returned to unread, keep counting. Nothing is
    /// recorded as read: Reading State only ever holds what the user did.
    func unreadTest(now: Date) -> (Article) -> Bool {
        let cutoff = now.addingTimeInterval(-Self.unreadWindow).milliseconds
        let favorites = Set(favoriteKeys)
        let protected = protectedUnread ?? []
        return { article in
            article.countsAsUnread
                && (article.timestamp >= cutoff || article.readAt > 0 || protected.contains(article.id)
                    || favorites.contains("feed:\(article.subscriptionId)"))
        }
    }

    /// Whether a list is empty only because its Shorts are hidden.
    public func isEmptyWithoutShorts(_ scope: Scope, unreadOnly: Bool, now: Date = .now) -> Bool {
        guard shorts.isOn, articles(in: scope, unreadOnly: unreadOnly, now: now).isEmpty else { return false }
        var all = self
        all.shorts.isOn = false
        return !all.articles(in: scope, unreadOnly: unreadOnly, now: now).isEmpty
    }

    public func search(_ query: SearchQuery, now: Date = .now, limit: Int = 200) -> [Article] {
        guard !query.isEmpty else { return [] }
        let start = query.maxAge.map { now.addingTimeInterval(-$0).milliseconds } ?? 0
        let matches = articles.values.filter { article in
            let inScope =
                switch query.place {
                case .everywhere: true
                case .boards: !article.boardIds.isEmpty
                case .readLater: article.isSaved
                case .annotated: article.isAnnotated
                case .recentlyRead: article.isRead
                }
            return inScope && article.timestamp >= start && query.matches(article)
        }
        return Array(matches.sorted(by: Self.newestFirst).prefix(limit))
    }

    public func unreadCounts(now: Date = .now) -> UnreadCounts {
        var counts = UnreadCounts()
        let foldersByFeed = Dictionary(subscriptions.map { ($0.id, $0.folders) }, uniquingKeysWith: { first, _ in first })
        let unread = unreadTest(now: now)
        let todayStart = now.addingTimeInterval(-Self.todayWindow).milliseconds
        let index = storyIndex
        var duplicates: [Article] = []
        for article in articles.values {
            if index.members[article.id] != nil { duplicates.append(article) }
            guard unread(article) else { continue }
            guard let folders = foldersByFeed[article.subscriptionId], !shorts.hides(article) else { continue }
            counts.byFeed[article.subscriptionId, default: 0] += 1
            if !article.isBackfill && article.timestamp >= todayStart { counts.today += 1 }
            guard index.members[article.id] == nil else { continue }
            for folder in folders { counts.byFolder[folder, default: 0] += 1 }
            guard !article.isBackfill else { continue }
            counts.total += 1
        }
        let visible = duplicates.filter { !shorts.hides($0) }
        for story in grouped(visible) {
            if Story.isUnread(story.sources.filter { !$0.isBackfill }, using: unread) { counts.total += 1 }
            var byFolder: [String: [Article]] = [:]
            for source in story.sources {
                for folder in foldersByFeed[source.subscriptionId] ?? [] {
                    byFolder[folder, default: []].append(source)
                }
            }
            for (folder, sources) in byFolder where Story.isUnread(sources, using: unread) {
                counts.byFolder[folder, default: 0] += 1
            }
        }
        return counts
    }

    /// Articles worth keeping readable offline: everything saved, then the newest unread.
    public func offlineCandidates(unreadLimit: Int = 50) -> [Article] {
        let kept = articles.values.filter(\.isKept).sorted(by: Self.newestFirst)
        let eligible = filter(for: .all, unreadOnly: true, now: .now)
        let unread = articles.values.filter { !$0.isKept && eligible($0) }.sorted(by: Self.newestFirst)
        return kept + unread.prefix(unreadLimit)
    }

    static func newestFirst(_ a: Article, _ b: Article) -> Bool {
        (a.timestamp, a.id) > (b.timestamp, b.id)
    }
}
