import Foundation

/// An outbound link, independent of the article or newsletter issue containing it.
/// Keep query order, repeated keys, path case and fragments (including hash routes).
public struct LinkIdentity: Hashable, Sendable {
    public let value: String

    public init?(_ link: String) {
        guard var parts = URLComponents(string: link, encodingInvalidCharacters: false),
            let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
            let host = parts.host?.lowercased(), !host.isEmpty,
            parts.user == nil, parts.password == nil
        else { return nil }
        parts.scheme = scheme
        parts.host = host
        if parts.port == (scheme == "https" ? 443 : 80) { parts.port = nil }
        if let query = parts.percentEncodedQuery {
            let kept = query.split(separator: "&", omittingEmptySubsequences: false).filter { item in
                let key = String(item.prefix { $0 != "=" }).removingPercentEncoding?.lowercased() ?? ""
                return !key.hasPrefix("utm_") && !["fbclid", "gclid", "msclkid", "mc_cid", "mc_eid"].contains(key)
            }
            parts.percentEncodedQuery = kept.isEmpty ? nil : kept.joined(separator: "&")
        }
        if parts.path.isEmpty || parts.path == "/" {
            guard parts.queryItems?.contains(where: { $0.value?.isEmpty == false }) == true else { return nil }
            parts.path = "/"
        }
        guard let value = parts.string else { return nil }
        self.value = value
    }
}

public struct Story: Identifiable, Sendable {
    public let article: Article
    public let sources: [Article]
    public var id: String { article.id }

    // An undated source must not expire or bury a dated copy.
    static func earliestFirst(_ a: Article, _ b: Article) -> Bool {
        if (a.timestamp > 0) != (b.timestamp > 0) { return a.timestamp > 0 }
        return (a.timestamp, a.id) < (b.timestamp, b.id)
    }

    // Use the original publication date for expiry, but each source's own
    // eligibility (including quiet protection, favorites and backfill).
    static func isUnread(_ sources: [Article], using unread: (Article) -> Bool) -> Bool {
        guard let first = sources.first else { return false }
        return sources.contains { source in
            var candidate = source
            candidate.timestamp = first.timestamp
            return unread(candidate)
        }
    }
}

struct StoryIndex: Sendable {
    var members: [String: [String]] = [:]

    init(_ library: Library) {
        var feeds = Set<String>()
        var fallback: Set<LinkIdentity> = []
        for feed in library.subscriptions {
            guard feed.kind != "newsletter", feed.kind != "monitor",
                URL(string: feed.xmlUrl)?.host()?.lowercased() != "inbox.invalid"
            else { continue }
            feeds.insert(feed.id)
            fallback.formUnion([feed.htmlUrl, feed.xmlUrl].compactMap(LinkIdentity.init))
        }
        var groups: [LinkIdentity: [Article]] = [:]
        for article in library.articles.values {
            guard feeds.contains(article.subscriptionId), let key = LinkIdentity(article.link),
                !fallback.contains(key), library.separatedLinks?.contains(key.value) != true
            else { continue }
            groups[key, default: []].append(article)
        }
        for group in groups.values where group.count > 1 {
            // A publisher reusing the same address makes the whole match ambiguous.
            guard Set(group.map(\.subscriptionId)).count == group.count else { continue }
            let ids = group.sorted(by: Story.earliestFirst).map(\.id)
            for id in ids { members[id] = ids }
        }
    }
}

extension Library {
    var storyIndex: StoryIndex { cachedStories ?? StoryIndex(self) }

    /// Input has already passed scope and source filters. Never pull a hidden feed into attribution.
    func grouped(_ candidates: [Article]) -> [Story] {
        let index = storyIndex
        var buckets: [String: [Article]] = [:]
        for article in candidates {
            buckets[index.members[article.id]?.first ?? article.id, default: []].append(article)
        }
        return buckets.values.map { sources in
            // A later syndication should not move the story to the top.
            let ordered = sources.sorted(by: Story.earliestFirst)
            return Story(article: ordered[0], sources: ordered)
        }
    }

    private func sourceFilter(in scope: Scope, streamFilter: StreamFilter, now: Date) -> (Article) -> Bool {
        let included = streamFilter == .latest ? nil : feedIDs(matching: streamFilter, now: now)
        let matches = filter(for: scope, unreadOnly: false, now: now)
        return { matches($0) && included?.contains($0.subscriptionId) != false }
    }

    /// Frozen unread rows still need live attribution after reads or incremental sync.
    public func attribution(in scope: Scope, streamFilter: StreamFilter, now: Date = .now) -> (Article) -> Story? {
        switch scope {
        case .all, .folder: break
        default: return { _ in nil }
        }
        let matches = sourceFilter(in: scope, streamFilter: streamFilter, now: now)
        let index = storyIndex
        return { [articles] article in
            guard let ids = index.members[article.id], matches(article) else { return nil }
            let sources = ids.compactMap { articles[$0] }.filter(matches)
            return sources.count > 1 ? Story(article: article, sources: sources) : nil
        }
    }

    public func stories(in scope: Scope, unreadOnly: Bool = false, oldestFirst: Bool = false,
        streamFilter: StreamFilter = .latest, now: Date = .now) -> [Story] {
        switch scope {
        case .all, .folder:
            let candidates = articles.values.filter(sourceFilter(in: scope, streamFilter: streamFilter, now: now))
            let unread = unreadTest(now: now)
            let sorted = grouped(candidates).filter { !unreadOnly || Story.isUnread($0.sources, using: unread) }
                .sorted { Self.newestFirst($0.article, $1.article) }
            return oldestFirst ? sorted.reversed() : sorted
        default:
            return articles(in: scope, unreadOnly: unreadOnly, oldestFirst: oldestFirst, streamFilter: streamFilter, now: now)
                .map { Story(article: $0, sources: [$0]) }
        }
    }
}
