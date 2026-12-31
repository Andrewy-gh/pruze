import Foundation

public struct NewsletterIssue: Codable, Sendable {
    public struct Section: Codable, Sendable {
        public let title: String
        public let stories: [NewsletterStory]
    }

    public let link: String
    public let partial: Bool
    public let sections: [Section]
}

public struct NewsletterStory: Codable, Sendable, Identifiable {
    public let title: String
    public let link: String
    public let summary: String
    public let readingTime: String
    public let sponsored: Bool
    public struct Reference: Codable, Sendable {
        public let label: String
        public let link: String
        public var url: URL? { NewsletterStory.webURL(link) }
    }
    public let references: [Reference]?

    public var id: String { LinkIdentity(link)?.value ?? link }

    public var url: URL? { Self.webURL(link) }

    private static func webURL(_ link: String) -> URL? {
        guard let url = URL(string: link), ["http", "https"].contains(url.scheme?.lowercased()),
            url.host()?.isEmpty == false, url.user() == nil, url.password() == nil
        else { return nil }
        return url
    }
}

struct Newsletters: Codable, Sendable {
    var feeds: Set<String> = []
    var issues: [String: NewsletterIssue] = [:]
    var saved: [NewsletterStory] = []
    var opened: Set<String> = []
}

extension Library {
    public func downloadsIssues(_ feed: String) -> Bool {
        newsletters?.feeds.contains(feed) == true
    }

    public mutating func setDownloadsIssues(_ enabled: Bool, feed: String) {
        guard subscription(feed)?.kind == "rss" else { return }
        if newsletters == nil { newsletters = Newsletters() }
        if enabled { newsletters?.feeds.insert(feed) }
        else { newsletters?.feeds.remove(feed) }
        pruneNewsletters()
    }

    mutating func pruneNewsletters() {
        guard var state = newsletters else { return }
        state.feeds.formIntersection(subscriptions.filter { $0.kind == "rss" }.map(\.id))
        let retained = state.issues.filter { id, issue in
            guard let article = articles[id] else { return false }
            return state.feeds.contains(article.subscriptionId) && article.link == issue.link
        }
        state.issues = retained
        newsletters = state
    }

    public func newsletterIssue(_ id: String) -> NewsletterIssue? {
        newsletters?.issues[id]
    }

    public mutating func storeIssue(_ issue: NewsletterIssue, for article: Article) {
        guard downloadsIssues(article.subscriptionId), articles[article.id]?.subscriptionId == article.subscriptionId,
            articles[article.id]?.link == issue.link, article.link == issue.link else { return }
        newsletters?.issues[article.id] = issue
    }

    // Limit automatic downloads to recent issues. Older issues load when opened.
    public func issueCandidates(excluding skipped: Set<String> = []) -> [Article] {
        guard let feeds = newsletters?.feeds, !feeds.isEmpty else { return [] }
        var counts: [String: Int] = [:]
        return Array(articles.values.filter { feeds.contains($0.subscriptionId) && $0.url != nil }
            .sorted(by: Self.newestFirst).filter { article in
                counts[article.subscriptionId, default: 0] += 1
                return counts[article.subscriptionId, default: 0] <= 3 && !skipped.contains(article.id) && newsletterIssue(article.id) == nil
            }.prefix(8))
    }

    public var savedNewsletterStories: [NewsletterStory] { newsletters?.saved ?? [] }

    public mutating func toggleNewsletterSave(_ story: NewsletterStory) {
        if savedNewsletterStories.contains(where: { $0.id == story.id }) {
            newsletters?.saved.removeAll { $0.id == story.id }
        } else {
            newsletters?.saved.insert(story, at: 0)
        }
    }

    public mutating func openedNewsletterStory(_ story: NewsletterStory) {
        newsletters?.opened.insert(story.id)
    }

    public var readNewsletterLinks: Set<String> {
        var links = newsletters?.opened ?? []
        for article in articles.values where article.isRead {
            if let link = LinkIdentity(article.link) { links.insert(link.value) }
        }
        return links
    }
}
