import Foundation

/// Times are epoch milliseconds, matching the server.
public typealias Milliseconds = Int64

extension Date {
    public var milliseconds: Milliseconds { Milliseconds(timeIntervalSince1970 * 1000) }
    public init(milliseconds: Milliseconds) {
        self.init(timeIntervalSince1970: TimeInterval(milliseconds) / 1000)
    }
}

public struct Subscription: Codable, Hashable, Identifiable, Sendable {
    public var id: String
    public var title: String
    public let folder: String
    public let folders: [String]
    public var xmlUrl: String
    public var kind: String?
    public var htmlUrl: String
    public var alwaysFetchFullText: Bool
    /// Why the last fetch failed, or empty when it worked.
    public var error: String
    /// When the feed last answered properly, or zero for never. Older servers don't say.
    public var updatedAt: Milliseconds?

    public init(
        id: String, title: String, folder: String, xmlUrl: String, htmlUrl: String, error: String = "",
        updatedAt: Milliseconds? = nil, folders: [String] = [], alwaysFetchFullText: Bool = false
    ) {
        self.id = id
        self.title = title
        var seen = Set<String>()
        let names = folders.filter { seen.insert($0).inserted }
        self.folder = names.first ?? folder
        self.folders = names.isEmpty ? [folder] : names
        self.xmlUrl = xmlUrl
        self.htmlUrl = htmlUrl
        self.error = error
        self.updatedAt = updatedAt
        self.alwaysFetchFullText = alwaysFetchFullText
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try values.decodeIfPresent(String.self, forKey: .kind)
        try self.init(
            id: values.decode(String.self, forKey: .id), title: values.decode(String.self, forKey: .title),
            folder: values.decode(String.self, forKey: .folder), xmlUrl: values.decode(String.self, forKey: .xmlUrl),
            htmlUrl: values.decode(String.self, forKey: .htmlUrl), error: values.decode(String.self, forKey: .error),
            updatedAt: values.decodeIfPresent(Milliseconds.self, forKey: .updatedAt),
            folders: values.decodeIfPresent([String].self, forKey: .folders) ?? [],
            alwaysFetchFullText: values.decodeIfPresent(Bool.self, forKey: .alwaysFetchFullText) ?? false)
        self.kind = kind
    }

    public var host: String {
        let host = URL(string: htmlUrl)?.host() ?? URL(string: xmlUrl)?.host() ?? xmlUrl
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }
}

public struct Board: Codable, Hashable, Identifiable, Sendable {
    public var id: String
    public var title: String

    public init(id: String, title: String) {
        self.id = id
        self.title = title
    }
}

public struct FullText: Codable, Equatable, Sendable {
    public let html: String
    public let version: String
    public let extractedAt: Milliseconds

    public init(html: String, version: String, extractedAt: Milliseconds) {
        self.html = html
        self.version = version
        self.extractedAt = extractedAt
    }
}

public struct Article: Codable, Hashable, Identifiable, Sendable {
    public var id: String
    public var subscriptionId: String
    public var feedTitle: String
    public var title: String
    public var link: String
    public var discussionUrl: String?
    public var summary: String
    public var author: String
    public var image: String
    /// Changes when the publisher edits the text, so a downloaded copy is known to be old.
    public var contentVersion: String?
    /// Independent of the original feed body. Missing on older servers.
    public var fullTextVersion: String?
    /// Zero when the publisher gave no date.
    public var timestamp: Milliseconds
    public var isBackfill: Bool
    public var isRead: Bool
    public var isSaved: Bool
    /// When the user last changed the read value, or zero if never.
    public var readAt: Milliseconds
    public var savedAt: Milliseconds
    public var note: String
    public var highlights: [String]
    public var boardIds: [String]

    public init(
        id: String, subscriptionId: String, feedTitle: String = "", title: String, link: String = "",
        summary: String = "", author: String = "", image: String = "", timestamp: Milliseconds,
        isBackfill: Bool = false, isRead: Bool = false, isSaved: Bool = false, readAt: Milliseconds = 0,
        savedAt: Milliseconds = 0, note: String = "", highlights: [String] = [], boardIds: [String] = []
    ) {
        self.id = id
        self.subscriptionId = subscriptionId
        self.feedTitle = feedTitle
        self.title = title
        self.link = link
        self.summary = summary
        self.author = author
        self.image = image
        self.timestamp = timestamp
        self.isBackfill = isBackfill
        self.isRead = isRead
        self.isSaved = isSaved
        self.readAt = readAt
        self.savedAt = savedAt
        self.note = note
        self.highlights = highlights
        self.boardIds = boardIds
    }

    public var date: Date? { timestamp > 0 ? Date(milliseconds: timestamp) : nil }

    public var url: URL? {
        guard let url = URL(string: link), ["http", "https"].contains(url.scheme?.lowercased()) else { return nil }
        return url
    }

    /// Image address over HTTPS, since iOS blocks plain HTTP outside web content.
    public var imageURL: URL? {
        guard let page = URL(string: image, relativeTo: url)?.absoluteURL,
            var parts = URLComponents(url: page, resolvingAgainstBaseURL: false),
            ["http", "https"].contains(parts.scheme?.lowercased())
        else { return nil }
        parts.scheme = "https"
        return parts.url
    }

    /// Backfill joins the unread count only after the user has interacted with it. The library
    /// also stops counting articles that have waited too long; see `Library.isUnread`.
    public var countsAsUnread: Bool {
        !isRead && (!isBackfill || readAt > 0 || savedAt > 0)
    }

    public var isAnnotated: Bool { !note.isEmpty || !highlights.isEmpty }

    /// The user deliberately kept this article, so it outlives its subscription.
    public var isKept: Bool { isSaved || isAnnotated || !boardIds.isEmpty }
}

/// Which YouTube Shorts to leave out of feeds and unread counts. A setting of this device.
public struct ShortsFilter: Equatable, Sendable {
    public var isOn: Bool
    /// Feeds that list their Shorts even when the filter is on.
    public var exceptions: Set<String>

    public init(isOn: Bool = false, exceptions: Set<String> = []) {
        self.isOn = isOn
        self.exceptions = exceptions
    }

    public func hides(_ article: Article) -> Bool {
        isOn && !exceptions.contains(article.subscriptionId) && article.isShort
    }
}

extension URL {
    fileprivate var isYouTube: Bool {
        guard let host = host()?.lowercased() else { return false }
        return host == "youtube.com" || host.hasSuffix(".youtube.com")
    }
}

extension Subscription {
    public var isYouTube: Bool { URL(string: xmlUrl)?.isYouTube ?? false }
}

extension Article {
    /// YouTube links Shorts as `/shorts/id` and other videos as `/watch?v=id`.
    public var isShort: Bool {
        // Most links are not Shorts, and this check is much cheaper than parsing each one.
        guard link.contains("/shorts/"), let url else { return false }
        return url.isYouTube && url.path().hasPrefix("/shorts/")
    }

    /// Matches a source by its name or by the host it links to.
    func isFrom(site: String) -> Bool {
        feedTitle.localizedStandardContains(site) || (URL(string: link)?.host() ?? "").localizedStandardContains(site)
    }
}

public struct SyncResponse: Codable, Sendable {
    public var epoch: String
    public var cursor: Int
    public var reset: Bool
    public var refreshing: Bool
    public var lastRefreshAt: Milliseconds
    public var subscriptions: [Subscription]
    public var boards: [Board]
    public var favorites: [String]
    public var articles: [Article]

    public init(
        epoch: String, cursor: Int, reset: Bool, refreshing: Bool = false, lastRefreshAt: Milliseconds = 0,
        subscriptions: [Subscription], boards: [Board] = [], favorites: [String] = [],
        articles: [Article]
    ) {
        self.epoch = epoch
        self.cursor = cursor
        self.reset = reset
        self.refreshing = refreshing
        self.lastRefreshAt = lastRefreshAt
        self.subscriptions = subscriptions
        self.boards = boards
        self.favorites = favorites
        self.articles = articles
    }
}

/// An intentional user action. It is applied locally at once and sent when the server is reachable.
public struct SyncAction: Codable, Hashable, Identifiable, Sendable {
    public enum Kind: String, Codable, Sendable {
        case read, readCleared, saved, note, boardItem, board, boardDeleted, highlights, favorites
    }

    public var id: String
    public var at: Milliseconds
    public var kind: Kind
    public var articleId: String?
    public var boardId: String?
    public var value: Bool?
    public var title: String?
    public var text: String?
    public var phrases: [String]?

    private init(_ kind: Kind, at date: Date) {
        id = UUID().uuidString
        at = date.milliseconds
        self.kind = kind
    }

    public static func read(_ articleId: String, _ value: Bool, at date: Date = .now) -> Self {
        var action = Self(.read, at: date)
        action.articleId = articleId
        action.value = value
        return action
    }

    /// Undoes marking `article` read, given how it was before. An article the user had never
    /// touched goes back to untouched, so old Backfill doesn't start counting as unread.
    public static func restoreUnread(_ article: Article, at date: Date = .now) -> Self {
        guard article.readAt == 0 else { return .read(article.id, false, at: date) }
        var action = Self(.readCleared, at: date)
        action.articleId = article.id
        return action
    }

    public static func saved(_ articleId: String, _ value: Bool, at date: Date = .now) -> Self {
        var action = Self(.saved, at: date)
        action.articleId = articleId
        action.value = value
        return action
    }

    public static func note(_ articleId: String, _ text: String, at date: Date = .now) -> Self {
        var action = Self(.note, at: date)
        action.articleId = articleId
        action.text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return action
    }

    public static func boardItem(_ articleId: String, board: String, _ value: Bool, at date: Date = .now) -> Self {
        var action = Self(.boardItem, at: date)
        action.articleId = articleId
        action.boardId = board
        action.value = value
        return action
    }

    /// Creates or renames a board. Returns nil for a blank title, which the server would refuse.
    public static func board(_ id: String, title: String, at date: Date = .now) -> Self? {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return nil }
        var action = Self(.board, at: date)
        action.boardId = id
        action.title = title
        return action
    }

    public static func deleteBoard(_ id: String, at date: Date = .now) -> Self {
        var action = Self(.boardDeleted, at: date)
        action.boardId = id
        return action
    }

    public static func highlights(_ articleId: String, _ passages: [String], at date: Date = .now) -> Self {
        var action = Self(.highlights, at: date)
        action.articleId = articleId
        action.phrases = passages
        return action
    }

    public static func favorites(_ scopes: [Scope], at date: Date = .now) -> Self {
        var action = Self(.favorites, at: date)
        action.phrases = scopes.compactMap(\.favoriteKey)
        return action
    }
}
