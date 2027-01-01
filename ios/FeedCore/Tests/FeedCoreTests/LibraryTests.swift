import Foundation
import Testing

@testable import FeedCore

private let now = Date(timeIntervalSince1970: 1_780_000_000)

private func article(
    _ id: String, feed: String = "f1", hoursAgo: Double = 1, backfill: Bool = false, title: String? = nil
) -> Article {
    Article(
        id: id, subscriptionId: feed, title: title ?? id,
        timestamp: now.addingTimeInterval(-hoursAgo * 3600).milliseconds, isBackfill: backfill)
}

private func response(_ articles: [Article], reset: Bool = true, feeds: [String] = ["f1", "f2"]) -> SyncResponse {
    SyncResponse(
        epoch: "e", cursor: 1, reset: reset,
        subscriptions: feeds.map {
            Subscription(id: $0, title: $0, folder: $0 == "f1" ? "Tech" : "Art", xmlUrl: "", htmlUrl: "")
        },
        articles: articles)
}

private func library(_ articles: Article...) -> Library {
    var library = Library()
    library.merge(response(articles))
    return library
}

@Test func mainFeedExcludesBackfillAndItCountsOnlyAfterInteraction() {
    var library = library(article("new"), article("old", backfill: true))
    #expect(library.articles(in: .all).map(\.id) == ["new"])
    #expect(library.articles(in: .feed("f1")).count == 2)
    #expect(library.articles(in: .feed("f1"), unreadOnly: true, now: now).map(\.id) == ["new"])
    #expect(library.unreadCounts(now: now).byFeed["f1"] == 1)

    library.perform([.read("old", true)])
    library.perform([.read("old", false)])
    #expect(library.unreadCounts(now: now).byFeed["f1"] == 2)
    #expect(library.unreadCounts(now: now).total == 1)
}

@Test func todayCoversOneDay() {
    let library = library(article("fresh", hoursAgo: 23), article("yesterday", hoursAgo: 25))
    #expect(library.articles(in: .today, now: now).map(\.id) == ["fresh"])
    #expect(library.unreadCounts(now: now).today == 1)
}

@Test func unsentActionsSurviveAMergeUntilConfirmed() {
    var library = library(article("a"))
    library.perform([.read("a", true), .saved("a", true)])
    library.merge(response([article("a")], reset: false))
    #expect(library.articles["a"]?.isRead == true)
    #expect(library.articles["a"]?.isSaved == true)

    library.confirm([library.pending[0]])
    library.merge(response([article("a")], reset: false))
    #expect(library.articles["a"]?.isRead == false)
    #expect(library.articles["a"]?.isSaved == true)
}

@Test func unfollowingDropsArticlesUnlessKept() {
    var library = library(article("plain"), article("saved"), article("other", feed: "f2"))
    library.perform([.saved("saved", true)])
    library.merge(response([], reset: false, feeds: ["f2"]))
    #expect(Set(library.articles.keys) == ["saved", "other"])
    #expect(library.articles(in: .all).map(\.id) == ["other"])
    #expect(library.articles(in: .readLater).map(\.id) == ["saved"])
}

@Test func onlyYouTubeShortsAddressesAreShorts() {
    func isShort(_ link: String) -> Bool { Article(id: "a", subscriptionId: "f1", title: "", link: link, timestamp: 0).isShort }
    #expect(isShort("https://www.youtube.com/shorts/abc123"))
    #expect(isShort("https://m.youtube.com/shorts/abc123?feature=share"))
    #expect(!isShort("https://www.youtube.com/watch?v=abc123"))
    #expect(!isShort("https://www.youtube.com/watch?v=abc123&from=/shorts/"))
    #expect(!isShort("https://example.com/shorts/linen"))
    #expect(!isShort("https://notyoutube.com/shorts/abc123"))
    #expect(!isShort(""))
}

@Test func hiddenShortsLeaveFeedsAndCountsButNotCollections() throws {
    var short = article("short")
    short.link = "https://www.youtube.com/shorts/abc"
    var library = library(short, article("video"))
    #expect(library.unreadCounts(now: now).total == 2)

    library.shorts = ShortsFilter(isOn: true)
    for scope in [Scope.today, .all, .folder("Tech"), .feed("f1")] {
        #expect(library.articles(in: scope, now: now).map(\.id) == ["video"])
    }
    let counts = library.unreadCounts(now: now)
    #expect([counts.total, counts.today, counts.byFeed["f1"], counts.byFolder["Tech"]] == [1, 1, 1, 1])
    library.perform([.saved("short", true)])
    #expect(library.articles(in: .readLater).map(\.id) == ["short"])

    library.shorts.exceptions = ["f1"]
    #expect(library.articles(in: .all, now: now).count == 2)
    #expect(library.unreadCounts(now: now).total == 2)

    let saved = try JSONDecoder().decode(Library.self, from: JSONEncoder().encode(library))
    #expect(saved.shorts == ShortsFilter() && saved.articles.count == 2 && saved.pending.count == 1)
}

@Test func pruningDropsReadArticlesBeforeUnreadOnes() {
    var library = library(
        article("unread", hoursAgo: 29 * 24), article("stale", hoursAgo: 31 * 24), article("staler", hoursAgo: 32 * 24),
        article("read", hoursAgo: 1), article("backfill", hoursAgo: 2, backfill: true),
        article("saved", hoursAgo: 90 * 24), article("returned", hoursAgo: 80 * 24))
    library.perform([.read("read", true), .read("saved", true), .saved("saved", true), .read("returned", true), .read("returned", false)])
    func left(_ limit: Int) -> Set<String> {
        var copy = library
        copy.prune(limit: limit, now: now)
        return Set(copy.articles.keys)
    }
    #expect(left(6).count == 7)
    #expect(left(4) == ["saved", "returned", "unread", "stale", "staler"])
    #expect(left(3) == ["saved", "returned", "unread", "stale"])
    #expect(left(0) == ["saved", "returned", "unread"])
}

@Test func unsentActionsStayWithTheirServer() {
    func pending(epoch: String, sameAddress: Bool) -> Int {
        var library = library(article("a"))
        library.perform([.read("a", true)])
        var other = response([article("a")])
        other.epoch = epoch
        library.leavePendingBehind(for: other, sameAddress: sameAddress)
        library.merge(other)
        return library.pending.count
    }
    #expect(pending(epoch: "e", sameAddress: false) == 1)
    #expect(pending(epoch: "rebuilt", sameAddress: true) == 1)
    #expect(pending(epoch: "other", sameAddress: false) == 0)
}

@Test func downloadsSkipOneFailureButStopWhenOffline() async {
    let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let file = LibraryFile(folder: folder)
    let articles = ["a", "b", "c"].map { article($0) }
    await file.download(articles) { id in
        if id == "a" { throw FeedError.unreachable }
        return id
    }
    #expect(await file.content(of: "b") == nil)
    await file.download(articles) { id in
        if id == "a" { throw FeedError.server("Article not found.") }
        return id
    }
    #expect(await file.content(of: "a") == nil)
    #expect(await file.content(of: "b")?.html == "b")
    #expect(await file.content(of: "c")?.html == "c")
}

@Test func subscriptionsFromOlderServersHaveNoUpdateTime() throws {
    let json = #"{"id":"f","title":"F","folder":"T","xmlUrl":"","htmlUrl":"","error":""}"#
    #expect(try JSONDecoder().decode(Subscription.self, from: Data(json.utf8)).updatedAt == nil)
}

@Test func showShortsIsOfferedOnlyWhenItWouldListSomething() {
    func offers(hoursAgo: Double, unreadOnly: Bool) -> Bool {
        var short = article("short", hoursAgo: hoursAgo)
        short.link = "https://www.youtube.com/shorts/abc"
        var library = library(short)
        library.shorts.isOn = true
        return library.isEmptyWithoutShorts(.feed("f1"), unreadOnly: unreadOnly, now: now)
    }
    #expect(offers(hoursAgo: 1, unreadOnly: true))
    #expect(!offers(hoursAgo: 31 * 24, unreadOnly: true))
    #expect(offers(hoursAgo: 31 * 24, unreadOnly: false))
}

@Test func boardsCanBeFilledRenamedAndDeleted() throws {
    var library = library(article("a"))
    library.perform([try #require(.board("b", title: " Ideas ")), .boardItem("a", board: "b", true)])
    #expect(library.boards == [Board(id: "b", title: "Ideas")])
    #expect(library.articles(in: .board("b")).count == 1)
    library.perform([.deleteBoard("b")])
    #expect(library.articles["a"]?.isKept == false)
    #expect(SyncAction.board("x", title: "  ") == nil)
}

@Test func searchNeedsEveryWordAndIgnoresAccents() {
    let library = library(article("a", title: "Café culture"), article("b", title: "Culture shock"))
    #expect(library.search(SearchQuery("cafe culture")).map(\.id) == ["a"])
    #expect(library.search(SearchQuery("  ")).isEmpty)
}

@Test func searchOperatorsAndScopes() {
    var library = library(
        article("mac", title: "Apple ships a Mac"), article("phone", title: "Apple ships an iPhone"),
        article("pear", hoursAgo: 100, title: "Pear ships early"))
    func ids(_ text: String, place: SearchQuery.Place = .everywhere, maxAge: TimeInterval? = nil) -> Set<String> {
        Set(library.search(SearchQuery(text, place: place, maxAge: maxAge), now: now).map(\.id))
    }
    #expect(ids("apple -iphone") == ["mac"])
    #expect(ids("apple NOT iphone") == ["mac"])
    #expect(ids("mac OR pear ships") == ["mac", "pear"])
    #expect(ids("“ships early”") == ["pear"])
    #expect(ids("early AND ships") == ["pear"])
    #expect(ids("ships", maxAge: 86_400) == ["mac", "phone"])
    #expect(ids("OR") == [])
    library.perform([.highlights("mac", ["thin and light"])])
    #expect(ids("\"thin and\"", place: .annotated) == ["mac"])
    #expect(ids("ships", place: .annotated) == ["mac"])
}

@Test func unreadExpiresAfterThirtyDaysExceptInFavorites() {
    var library = library(article("old", hoursAgo: 31 * 24), article("new"))
    #expect(library.unreadCounts(now: now).total == 1)
    #expect(library.articles(in: .all, now: now).count == 2)
    #expect(library.articles["old"]?.isRead == false)
    library.perform([.favorites([.feed("f1"), .folder("Gone"), .folder("Tech")])])
    #expect(library.unreadCounts(now: now).total == 2)
    #expect(library.favorites == [.feed("f1"), .folder("Tech")])
}

@Test func addressesAreCompletedSensibly() {
    #expect(ServerConnection(address: "reader.local:4173", token: "")?.url.absoluteString == "http://reader.local:4173")
    #expect(ServerConnection(address: "reader.local:4173/", token: "")?.url.absoluteString == "http://reader.local:4173")
    #expect(ServerConnection(address: "reader.example.test", token: "")?.url.absoluteString == "https://reader.example.test")
    #expect(ServerConnection(address: "", token: "") == nil)
    #expect(ServerConnection(address: "ftp://x", token: "") == nil)
}

@Test func readerEscapesTextAndFallsBackToTheSummary() {
    var item = article("a", title: "<b>Tags</b> & \"quotes\"")
    item.summary = "Short <i>summary</i>"
    item.link = "https://www.example.com/a?b=1&c=2"
    let html = ReaderDocument(
        article: item, contentHTML: "", fontSize: 17, font: .system, accentLight: "#000", accentDark: "#fff"
    ).html(nonce: "n")
    #expect(html.contains("&lt;b&gt;Tags&lt;/b&gt; &amp; &quot;quotes&quot;"))
    #expect(html.contains("Short &lt;i&gt;summary&lt;/i&gt;"))
    #expect(html.contains("href=\"https://www.example.com/a?b=1&amp;c=2\">Read on example.com"))
    #expect(html.contains("style-src 'nonce-n'"))
}

@Test func imagesUseHTTPSAndResolveAgainstTheArticle() {
    var item = article("a")
    item.link = "https://example.com/posts/1"
    item.image = "/hero.png"
    #expect(item.imageURL?.absoluteString == "https://example.com/hero.png")
    item.image = "http://cdn.example.com/x.jpg"
    #expect(item.imageURL?.absoluteString == "https://cdn.example.com/x.jpg")
    item.image = ""
    item.link = ""
    #expect(item.imageURL == nil)
}

@Test func libraryRoundTripsThroughDisk() async throws {
    let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let file = LibraryFile(folder: folder)
    var original = library(article("a"))
    original.perform([.note("a", "Remember this")])
    try await file.save(original)
    await file.saveContent(SavedContent(html: "<p>Hi</p>", version: "v1"), of: "a")
    await file.saveContent(SavedContent(html: "<p>Gone</p>"), of: "b")
    await file.removeContent(except: ["a"])

    let loaded = try #require(await LibraryFile(folder: folder).load())
    #expect(loaded.articles == original.articles)
    #expect(loaded.pending == original.pending)
    #expect(await file.content(of: "a") == SavedContent(html: "<p>Hi</p>", version: "v1"))
    #expect(await file.content(of: "b") == nil)
}

@Test func undoingABulkReadRestoresTheUnreadCount() {
    let returned = article("returned", hoursAgo: 24 * 40)
    var library = library(article("new"), article("old", backfill: true), returned)
    library.perform([.read("returned", false)])
    let before = library.unreadCounts(now: now)
    let articles = library.articles(in: .feed("f1"), now: now)
    library.perform(articles.map { .read($0.id, true) })
    #expect(library.unreadCounts(now: now).byFeed["f1"] == nil)
    library.perform(articles.map { .restoreUnread($0) })
    #expect(library.unreadCounts(now: now) == before)
    #expect(before.byFeed["f1"] == 2)
}

@Test func renamingAFeedRenamesItsStoredArticles() {
    var library = library(article("a"))
    var feeds = library.subscriptions
    feeds[0].title = "Renamed"
    library.merge(SyncResponse(epoch: "e", cursor: 2, reset: false, subscriptions: feeds, articles: []))
    #expect(library.articles["a"]?.feedTitle == "Renamed")
}

@Test func plusSignsInAddressesReachTheServer() throws {
    let client = FeedClient(connection: try #require(ServerConnection(address: "http://localhost:1", token: "")))
    let address = "https://example.org/r/one+two/.rss"
    let url = try #require(client.request("GET", "api/discover", query: [URLQueryItem(name: "url", value: address)]).url)
    #expect(url.query()?.contains("+") == false)
    #expect(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first?.value == address)
}

@Test func todayGroupingTracksFolderMovesWithoutReplacingTheStream() {
    var library = library(article("story"))
    let revision = library.streamRevision
    let folders = library.primaryFolderByFeed
    library.perform([.read("story", true)])
    #expect(library.primaryFolderByFeed == folders)
    var update = response([], reset: false)
    update.subscriptions[0] = Subscription(id: "f1", title: "f1", folder: "New", xmlUrl: "", htmlUrl: "")
    library.merge(update)
    #expect(library.streamRevision == revision)
    #expect(library.primaryFolderByFeed["f1"] == "New")
    #expect(library.primaryFolderByFeed != folders)
}
