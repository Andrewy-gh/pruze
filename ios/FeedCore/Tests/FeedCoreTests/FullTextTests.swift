import Foundation
import Testing

#if canImport(FoundationNetworking)
    import FoundationNetworking
#endif

@testable import FeedCore

@Test func fullTextPreferencesSurviveReopeningAndStaleSync() throws {
    let legacy = #"{"id":"f","title":"Feed","folder":"Tech","xmlUrl":"","htmlUrl":"","error":""}"#
    let feed = try JSONDecoder().decode(Subscription.self, from: Data(legacy.utf8))
    #expect(!feed.alwaysFetchFullText)
    var library = Library()
    var sync = SyncResponse(epoch: "a", cursor: 1, reset: false, subscriptions: [feed], articles: [])
    library.merge(sync)
    library.setAlwaysFetchFullText(true, for: "f")
    library = try JSONDecoder().decode(Library.self, from: JSONEncoder().encode(library))
    library.merge(sync)
    #expect(library.subscription("f")?.alwaysFetchFullText == true)
    #expect(library.pendingFullText == ["f": true])
    #expect(library.pending.isEmpty)
    library.setAlwaysFetchFullText(false, for: "f")
    library.confirmFullText(true, for: "f")
    sync.subscriptions[0].alwaysFetchFullText = true
    library.merge(sync)
    #expect(library.pendingFullText == ["f": false])
    #expect(library.subscription("f")?.alwaysFetchFullText == false)
    library.confirmFullText(false, for: "f")
    #expect(library.pendingChangeCount == 0)
    library.merge(sync)
    #expect(library.subscription("f")?.alwaysFetchFullText == true)
    library.setAlwaysFetchFullText(false, for: "f")
    sync.epoch = "b"
    library.leavePendingBehind(for: sync, sameAddress: false)
    #expect(library.pendingFullText.isEmpty)
}

@Test func offlineFullTextFollowsSyncVersionsAndPreservesTheFeedBody() async throws {
    let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let file = LibraryFile(folder: folder)
    var article = Article(id: "a", subscriptionId: "f", title: "Post", link: "https://example.org/p",
                          timestamp: 1, highlights: ["Excerpt", "Full"])
    let feed = SavedContent(html: "<p>Excerpt</p>", version: "rss")
    let text = FullText(html: "<p>Full</p>", version: "one", extractedAt: 1)
    await file.saveContent(feed, of: article.id)
    await file.downloadFullText([article], epoch: "a") { _ in
        Issue.record("No extraction expected for an unversioned article")
        return text
    }
    article.fullTextVersion = "one"
    await file.downloadFullText([article], epoch: "a") { _ in text }
    let reopened = LibraryFile(folder: folder)
    #expect(await reopened.fullText(of: article, epoch: "a") == text)
    #expect(await reopened.content(of: article.id) == feed)
    #expect(await reopened.fullText(of: article, epoch: "b") == nil)
    await reopened.downloadFullText([article], epoch: "a") { _ in
        Issue.record("Unchanged copy was requested again")
        return text
    }
    article.fullTextVersion = "two"
    await reopened.downloadFullText([article], epoch: "a") { _ in throw FeedError.unreachable }
    #expect(await reopened.fullText(of: article, epoch: "a") == text)
    let newer = FullText(html: "<p>New</p>", version: "two", extractedAt: 2)
    await reopened.downloadFullText([article], epoch: "a") { _ in newer }
    try await reopened.saveFullText(text, of: article, epoch: "a")
    #expect(await reopened.fullText(of: article, epoch: "a") == newer)
    let original = article
    article.link = "https://example.org/changed"
    #expect(await reopened.fullText(of: article, epoch: "a") == nil)
    await reopened.erase()
    #expect(await file.fullText(of: original, epoch: "a") == nil)
}

private final class FullTextServer: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let url = request.url!
        var status = 200
        var response = #"{"html":"<p>Full</p>","version":"one","extractedAt":42}"#
        func body() -> [String: Bool]? {
            let stream = request.httpBodyStream ?? InputStream(data: request.httpBody ?? Data())
            stream.open()
            defer { stream.close() }
            return (try? JSONSerialization.jsonObject(with: stream)) as? [String: Bool]
        }
        switch (request.httpMethod, url.path) {
        case ("GET", "/api/articles/cached/full-text"):
            break
        case ("POST", "/api/articles/load/full-text"):
            #expect(body() == [:])
        case ("POST", "/api/articles/refresh/full-text"):
            #expect(body() == ["force": true])
            status = 422
            response = #"{"error":"Could not extract this article.","code":"restricted"}"#
        case ("PATCH", "/api/subscriptions/rejected"):
            if body() == ["alwaysFetchFullText": false] {
                response = "{}"
            } else {
                status = 422
                response = #"{"error":"Preference rejected."}"#
            }
        case ("PATCH", "/api/subscriptions/unauthorized"):
            status = 401
        case ("GET", "/api/sync"):
            do {
                response = String(decoding: try JSONEncoder().encode(offlineSnapshot()), as: UTF8.self)
            } catch {
                client?.urlProtocol(self, didFailWithError: error)
                return
            }
        case ("GET", "/api/articles/post/content"):
            response = #"{"html":"Feed body"}"#
        case ("POST", "/api/articles/issue/newsletter-issue"):
            response = """
                {"link":"https://example.org/issue","partial":false,"sections":[
                  {"title":"News","stories":[{"title":"Story","link":"https://example.org/story",
                   "summary":"Brief","readingTime":"","sponsored":false}]}]}
                """
        case ("PATCH", "/api/subscriptions/f"):
            #expect(body() == ["alwaysFetchFullText": false])
            response = "{}"
        default:
            Issue.record("Unexpected full text request")
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: status, httpVersion: nil,
                            headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(response.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@Test func fullTextRequestsDistinguishDownloadsLoadsAndExplicitRefresh() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [FullTextServer.self]
    let connection = try #require(ServerConnection(address: "https://example.org", token: ""))
    let client = FeedClient(connection: connection, session: URLSession(configuration: config))
    let cached = try await client.cachedFullText(of: "cached")
    let loaded = try await client.loadFullText(of: "load")
    #expect(loaded == cached)
    #expect(loaded.extractedAt == 42)
    await #expect(throws: FeedError.server("Could not extract this article.")) {
        try await client.loadFullText(of: "refresh", refresh: true)
    }
    try await client.setAlwaysFetchFullText(false, for: "f")
}

private func offlineSnapshot() -> SyncResponse {
    let feeds = ["rejected", "digest"].map { id in
        var feed = Subscription(id: id, title: id, folder: "News", xmlUrl: "https://example.org/\(id)", htmlUrl: "")
        feed.kind = "rss"
        return feed
    }
    return SyncResponse(epoch: "a", cursor: 2, reset: false, subscriptions: feeds, articles: [
        Article(id: "post", subscriptionId: "rejected", title: "Post", link: "https://example.org/post",
                timestamp: 1, isSaved: true),
        Article(id: "issue", subscriptionId: "digest", title: "Issue", link: "https://example.org/issue",
                timestamp: 2, isSaved: true)
    ])
}

@Test func rejectedPreferenceStillAllowsOfflineFeedAndNewsletterDownloads() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [FullTextServer.self]
    let connection = try #require(ServerConnection(address: "https://example.org", token: ""))
    let client = FeedClient(connection: connection, session: URLSession(configuration: config))
    var library = Library()
    library.merge(SyncResponse(epoch: "a", cursor: 1, reset: true,
                               subscriptions: offlineSnapshot().subscriptions, articles: []))
    library.setAlwaysFetchFullText(true, for: "rejected")
    library.setDownloadsIssues(true, feed: "digest")
    var preferences = FullTextPreferenceSync()
    let accepted = try await preferences.send(true, for: "rejected", using: client)
    #expect(!accepted)
    let response = try await client.sync(epoch: library.epoch, cursor: library.cursor)
    var fetching = response
    fetching.refreshing = true
    fetching.articles = []
    let firstWarning = preferences.merge(fetching, into: &library)
    #expect(firstWarning == .server("Preference rejected."))
    #expect(library.pendingFullText == ["rejected": true])
    // The completed poll carries the articles even though the PATCH remains rejected.
    let warning = preferences.merge(response, into: &library)
    #expect(warning == .server("Preference rejected."))
    #expect(library.cursor == 2)
    #expect(library.pendingFullText == ["rejected": true])
    #expect(library.subscription("rejected")?.alwaysFetchFullText == true)

    let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let file = LibraryFile(folder: folder)
    let post = try #require(library.offlineCandidates().first { $0.id == "post" })
    await file.download([post]) { try await client.content(of: $0) }
    #expect(await file.content(of: post.id)?.html == "Feed body")
    let issue = try #require(library.issueCandidates().first)
    let downloaded = try await client.newsletterIssue(of: issue)
    library.storeIssue(downloaded, for: issue)
    #expect(library.newsletterIssue(issue.id) != nil)

    var changed = preferences
    var edited = library
    edited.setAlwaysFetchFullText(false, for: "rejected")
    let staleWarning = changed.merge(response, into: &edited)
    #expect(staleWarning == nil)
    let sent = try await changed.send(false, for: "rejected", using: client)
    #expect(sent)

    var removed = response
    removed.subscriptions.removeAll { $0.id == "rejected" }
    let resolved = preferences.merge(removed, into: &library)
    #expect(resolved == nil)
    #expect(library.pendingFullText.isEmpty)
    await #expect(throws: FeedError.unauthorized) {
        var attempt = FullTextPreferenceSync()
        _ = try await attempt.send(true, for: "unauthorized", using: client)
    }
}

@Test func failedOfflineWriteStillReturnsValidTextAndKeepsTheLastGoodCopy() async throws {
    let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let article = Article(id: "post", subscriptionId: "f", title: "Post", link: "https://example.org/post", timestamp: 1)
    let old = FullText(html: "Saved", version: "v1", extractedAt: 10)
    let fresh = FullText(html: "Fetched", version: "v2", extractedAt: 20)
    let file = LibraryFile(folder: folder)
    try await file.saveFullText(old, of: article, epoch: "a")
    let failing = LibraryFile(folder: folder, writeFullText: { _, _ in throw CocoaError(.fileWriteOutOfSpace) })
    let result = try await failing.fullTextForReading(fresh, of: article, epoch: "a")
    #expect(result.text == fresh)
    #expect(!result.savedOffline)
    #expect(await file.fullText(of: article, epoch: "a") == old)
    let late = FullText(html: "Late", version: "v0", extractedAt: 5)
    let retained = try await failing.fullTextForReading(late, of: article, epoch: "a")
    #expect(retained.savedOffline && retained.text == old)
    for invalid in [FullText(html: "  ", version: "v3", extractedAt: 30), FullText(html: "Body", version: "", extractedAt: 30)] {
        await #expect(throws: FeedError.server("No readable text was found.")) {
            _ = try await failing.fullTextForReading(invalid, of: article, epoch: "a")
        }
    }
    let cancelled = LibraryFile(folder: folder, writeFullText: { _, _ in throw CancellationError() })
    await #expect(throws: CancellationError.self) {
        _ = try await cancelled.fullTextForReading(fresh, of: article, epoch: "a")
    }
}
