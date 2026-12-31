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
