import Foundation

public enum FeedBand: String, Codable, CaseIterable, Sendable {
    case occasional = "Occasional"
    case regular = "Regular"
    case daily = "Daily"
    case high = "High volume"
}

public enum FeedActivity: Equatable, Sendable {
    case measured(FeedBand), insufficient, dormant, failed

    public var title: String {
        switch self {
        case .measured(let band): band.rawValue
        case .insufficient: "Insufficient history"
        case .dormant: "Dormant"
        case .failed: "Fetch failed"
        }
    }
}

public enum StreamFilter: Hashable, Sendable {
    case latest, quiet, favorites, band(FeedBand)

    public var title: String {
        switch self {
        case .latest: "Latest"
        case .quiet: "Quiet feeds"
        case .favorites: "Favorites"
        case .band(let band): band.rawValue
        }
    }
}

struct FeedHistory: Codable, Sendable {
    static let day: Milliseconds = 86_400_000
    // Keep only dates and unique article IDs across cache pruning.
    var dates: [String: Milliseconds] = [:]
    var earliest: Milliseconds?
    var override: FeedBand?

    mutating func record(_ article: Article, now: Milliseconds) {
        let date = article.timestamp
        guard date > 0, date <= now else { return }
        // Saves and annotations survive pruning and cannot establish continuous coverage.
        if !article.isKept { earliest = min(earliest ?? date, date) }
        if date > now - 90 * Self.day { dates[article.id] = date }
    }

    func activity(at now: Milliseconds) -> FeedActivity {
        guard let earliest, earliest <= now else { return .insufficient }
        let span = min(90 * Self.day, now - earliest)
        let count = dates.values.count { $0 >= earliest && $0 > now - 90 * Self.day && $0 <= now }
        if count == 0 { return span == 90 * Self.day ? .dormant : .insufficient }
        // A short snapshot or launch burst doesn't establish a posting schedule.
        if span < 90 * Self.day {
            guard span >= 28 * Self.day, let latest = dates.values.max(),
                latest - earliest >= 21 * Self.day else { return .insufficient }
        }
        // For partial histories the first post anchors the interval. Count subsequent arrivals.
        let arrivals = span == 90 * Self.day ? count : count - 1
        let weekly = Double(arrivals) * 7 * Double(Self.day) / Double(span)
        switch weekly {
        case ..<1.5: return .measured(.occasional)
        case ..<5.5: return .measured(.regular)
        case ..<10.5: return .measured(.daily)
        default: return .measured(.high)
        }
    }
}

extension Library {
    public func activity(of feed: Subscription, now: Date = .now) -> FeedActivity {
        guard feed.error.isEmpty else { return .failed }
        return histories?[feed.id]?.activity(at: now.milliseconds) ?? .insufficient
    }

    public func bandOverride(for id: String) -> FeedBand? { histories?[id]?.override }

    public func feedIDs(matching filter: StreamFilter, now: Date = .now) -> Set<String> {
        if filter == .favorites {
            return Set(favorites.compactMap { if case .feed(let id) = $0 { id } else { nil } })
        }
        return Set(subscriptions.compactMap { feed in
            if filter == .latest { return feed.id }
            let band = bandOverride(for: feed.id).map(FeedActivity.measured) ?? activity(of: feed, now: now)
            guard case .measured(let value) = band else { return nil }
            return filter == .band(value) || (filter == .quiet && value == .occasional) ? feed.id : nil
        })
    }

    public mutating func setBandOverride(_ band: FeedBand?, for id: String, now: Date = .now) {
        guard subscription(id) != nil else { return }
        if histories == nil { updateHistory(now: now) }
        histories?[id, default: FeedHistory()].override = band
        protectQuietArticles(now: now)
    }

    mutating func updateHistory(now: Date) {
        let followed = Set(subscriptions.map(\.id))
        var updated = (histories ?? [:]).filter { followed.contains($0.key) }
        let time = now.milliseconds
        for (id, history) in updated {
            updated[id]?.dates = history.dates.filter { $0.value > time - 90 * FeedHistory.day }
        }
        for article in articles.values where followed.contains(article.subscriptionId) {
            updated[article.subscriptionId, default: FeedHistory()].record(article, now: time)
        }
        histories = updated
        protectQuietArticles(now: now)
    }

    // An unread quiet post stays protected even if its publisher later speeds up or fails.
    private mutating func protectQuietArticles(now: Date) {
        let quiet = feedIDs(matching: .quiet, now: now)
        let prior = protectedUnread ?? []
        protectedUnread = Set(articles.values.compactMap {
            $0.countsAsUnread && (quiet.contains($0.subscriptionId) || prior.contains($0.id)) ? $0.id : nil
        })
    }

    public func canMarkOnScroll(_ article: Article, in scope: Scope, now: Date = .now) -> Bool {
        guard scope.isMainFeed else { return false }
        let members = storyIndex.members[article.id] ?? [article.id]
        return members.allSatisfy { id in
            guard let source = articles[id] else { return false }
            return allowsScrollRead(source, now: now)
        }
    }

    private func allowsScrollRead(_ article: Article, now: Date) -> Bool {
        guard !article.isBackfill, protectedUnread?.contains(article.id) != true else { return false }
        if let band = bandOverride(for: article.subscriptionId) { return band != .occasional }
        guard let feed = subscription(article.subscriptionId) else { return false }
        return activity(of: feed, now: now) != .measured(.occasional)
    }
}
