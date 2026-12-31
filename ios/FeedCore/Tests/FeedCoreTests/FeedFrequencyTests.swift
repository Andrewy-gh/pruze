import Foundation
import Testing

@testable import FeedCore

private let clock = Date(timeIntervalSince1970: 1_800_000_000)

private func source(_ id: String, folder: String = "Tech", error: String = "") -> Subscription {
    Subscription(id: id, title: id, folder: folder, xmlUrl: "", htmlUrl: "", error: error)
}

private func post(_ feed: String, _ index: Int, days: Double) -> Article {
    Article(id: "\(feed)-\(index)", subscriptionId: feed, feedTitle: feed, title: feed,
            timestamp: clock.addingTimeInterval(-days * 86_400).milliseconds)
}

private func fixture(_ feeds: [Subscription], _ posts: [Article]) -> Library {
    var library = Library()
    library.merge(SyncResponse(epoch: "one", cursor: 1, reset: true, subscriptions: feeds, articles: posts), now: clock)
    return library
}

@Test func mixedStreamsKeepEverySourceInOrder() {
    let feeds = [source("code"), source("food", folder: "Cooking"), source("wire"), source("new")]
    let wire = (0..<180).map { post("wire", $0, days: Double($0) / 2) }
    let posts = wire + [post("code", 0, days: 42), post("code", 1, days: 2),
                        post("food", 0, days: 38), post("food", 1, days: 1), post("new", 0, days: 0)]
    var library = fixture(feeds, posts)
    library.perform([.favorites([.folder("Tech"), .feed("wire")])])
    let latest = library.articles(in: .all, unreadOnly: true, now: clock)
    #expect(latest == posts.sorted(by: Library.newestFirst))
    let quiet = library.articles(in: .all, unreadOnly: true, streamFilter: .quiet, now: clock)
    #expect(quiet.map(\.id) == ["food-1", "code-1", "food-0", "code-0"])
    let tech = library.articles(in: .folder("Tech"), streamFilter: .quiet, now: clock)
    #expect(tech.map(\.id) == ["code-1", "code-0"])
    #expect(library.articles(in: .all, streamFilter: .favorites, now: clock) == wire)
    #expect(library.articles(in: .folder("Cooking"), streamFilter: .favorites, now: clock).isEmpty)
    #expect(library.feedIDs(matching: .band(.high), now: clock) == ["wire"])
    #expect(library.canMarkOnScroll(wire[0], in: .all, now: clock))
    for article in quiet {
        #expect(!library.canMarkOnScroll(article, in: .all, now: clock))
        #expect(!library.canMarkOnScroll(article, in: .today, now: clock))
    }
    library.prune(limit: 0, now: clock)
    let later = clock.addingTimeInterval(120 * 86_400)
    #expect(library.unreadCounts(now: later).byFeed["code"] == 2)
    library.perform([.read("code-0", true)])
    #expect(library.unreadCounts(now: later).byFeed["code"] == 1)
}

@Test func rollingBoundariesAndBursts() {
    let feed = source("a")
    let cases: [(Int, FeedBand)] = [(1, .occasional), (19, .occasional), (20, .regular), (70, .regular),
                                    (71, .daily), (134, .daily), (135, .high)]
    for (count, expected) in cases {
        let burst = (0..<count).map { post("a", $0, days: 1) }
        let library = fixture([feed], burst + burst + [post("a", -1, days: 90), post("a", -2, days: -1)])
        #expect(library.activity(of: feed, now: clock) == .measured(expected))
    }
}

@Test func shortAndUnhealthyHistories() {
    let feed = source("a")
    let burst = (0..<20).map { post("a", $0, days: Double($0) / 2) }
    #expect(fixture([feed], burst).activity(of: feed, now: clock) == .insufficient)
    #expect(fixture([feed], []).activity(of: feed, now: clock) == .insufficient)
    #expect(fixture([feed], [post("a", 1, days: 91)]).activity(of: feed, now: clock) == .dormant)
    let isolated = (0..<6).map { post("a", $0, days: 40) }
    #expect(fixture([feed], isolated).activity(of: feed, now: clock) == .insufficient)
    let failed = source("a", error: "Offline")
    #expect(fixture([failed], burst).activity(of: failed, now: clock) == .failed)
    let daily = (0...28).map { post("a", $0, days: Double($0)) }
    #expect(fixture([feed], daily).activity(of: feed, now: clock) == .measured(.daily))
}

@Test func localOverrideSurvivesSaveAndSyncWithoutChangingFolders() throws {
    let feed = source("a")
    var library = fixture([feed], [post("a", 1, days: 31)])
    library.setBandOverride(.occasional, for: feed.id, now: clock)
    let data = try JSONEncoder().encode(library)
    library = try JSONDecoder().decode(Library.self, from: data)
    library.merge(SyncResponse(epoch: "one", cursor: 2, reset: false, subscriptions: [feed], articles: []), now: clock)
    #expect(library.feedIDs(matching: .quiet, now: clock) == ["a"])
    #expect(library.subscriptions == [feed])
    #expect(library.pending.isEmpty)
    #expect(library.favorites.isEmpty)
    library.setBandOverride(nil, for: feed.id, now: clock)
    #expect(library.feedIDs(matching: .quiet, now: clock).isEmpty)
    #expect(library.unreadCounts(now: clock).total == 1)
}

@Test func rebuildingSameServerPreservesQuietPreferencesButSwitchingLibrariesDoesNot() {
    let feed = source("a")
    let posts = [post("a", 1, days: 40)]
    var library = fixture([feed], posts)
    library.setBandOverride(.occasional, for: feed.id, now: clock)
    let rebuilt = SyncResponse(epoch: "two", cursor: 1, reset: true, subscriptions: [feed], articles: posts)
    library.merge(rebuilt, now: clock)
    #expect(library.bandOverride(for: feed.id) == .occasional)
    #expect(library.unreadCounts(now: clock).total == 1)
    let other = SyncResponse(epoch: "three", cursor: 1, reset: true, subscriptions: [feed], articles: posts)
    library.leavePendingBehind(for: other, sameAddress: false)
    library.merge(other, now: clock)
    #expect(library.bandOverride(for: feed.id) == nil)
    #expect(library.unreadCounts(now: clock).total == 0)
}

@Test func retainedSaveDoesNotEstablishCoverageOfPrunedHistory() {
    let feed = source("a")
    var old = post("a", -1, days: 120)
    old.isSaved = true
    let recent = (0..<14).map { post("a", $0, days: Double($0)) }
    let library = fixture([feed], recent + [old])
    #expect(library.activity(of: feed, now: clock) == .insufficient)
    #expect(library.canMarkOnScroll(recent[0], in: .all, now: clock))
}

@Test func keptPostsBeforePartialCoverageDoNotInflateWeeklyRate() {
    let feed = source("a")
    let weekly = (0..<5).map { post("a", $0, days: Double($0 * 7)) }
    let saved = (5..<15).map { index in
        var article = post("a", index, days: Double(40 + index))
        article.isSaved = true
        return article
    }
    let library = fixture([feed], weekly + saved)
    #expect(library.activity(of: feed, now: clock) == .measured(.occasional))
}

@Test func limitedSnapshotKeepsMissingProtectedPostsOnlyWhileFollowed() {
    let feed = source("a")
    let article = post("a", 1, days: 60)
    var library = fixture([feed], [article])
    library.setBandOverride(.occasional, for: feed.id, now: clock)
    library.merge(SyncResponse(epoch: "one", cursor: 2, reset: true, subscriptions: [feed], articles: []), now: clock)
    #expect(library.unreadCounts(now: clock).total == 1)
    library.merge(SyncResponse(epoch: "one", cursor: 3, reset: true, subscriptions: [], articles: []), now: clock)
    #expect(library.articles[article.id] == nil)
}
