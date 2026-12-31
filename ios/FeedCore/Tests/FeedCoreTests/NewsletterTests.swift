import Foundation
import Testing
#if canImport(FoundationNetworking)
    import FoundationNetworking
#endif
@testable import FeedCore

private let fixture = """
    {"link":"https://tldr.tech/tech/2026-12-31","partial":true,"sections":[
      {"title":"Science","stories":[{"title":"Lab","link":"https://example.org/lab?utm_source=tldr",
       "summary":"An editor’s take & caveat.","readingTime":"4 minute read","sponsored":true,"references":[{"label":"Details","link":"https://example.org/more"}]}]},
      {"title":"","stories":[{"title":"More","link":"https://example.org/more",
       "summary":"Short.","readingTime":"","sponsored":false}]}]}
    """
private let headline = Article(id: "issue", subscriptionId: "digest", title: "Headlines",
    link: "https://tldr.tech/tech/2026-12-31", timestamp: 100)

private final class IssueServer: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        #expect(url.host() == "server.test")
        #expect(request.httpMethod == "POST")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic")
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        let stream = request.httpBodyStream ?? InputStream(data: request.httpBody ?? Data())
        stream.open()
        defer { stream.close() }
        let body = try? JSONSerialization.jsonObject(with: stream)
        #expect(body as? [String: String] == [:])
        let unsupported = url.path == "/api/articles/error/newsletter-issue"
        #expect(unsupported || url.path == "/api/articles/issue/newsletter-issue")
        let response = HTTPURLResponse(url: url, statusCode: unsupported ? 422 : 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data((unsupported ? "{}" : fixture).utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@Test func newsletterContractAndFallback() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [IssueServer.self]
    let connection = try #require(ServerConnection(address: "https://server.test", token: "synthetic"))
    let client = FeedClient(connection: connection, session: URLSession(configuration: config))
    let issue = try await client.newsletterIssue(of: headline)
    #expect(issue.partial)
    #expect(issue.sections.map(\.title) == ["Science", ""])
    let story = issue.sections[0].stories[0]
    #expect(story.references?.first?.url?.absoluteString == "https://example.org/more")
    let fallback = ReaderDocument(article: headline, contentHTML: "<p>Offline</p>", fontSize: 17,
        font: .system, accentLight: "#000", accentDark: "#fff").html(allowRemoteMedia: false)
    #expect(fallback.contains("Offline") && !fallback.contains("img-src https:"))
    #expect(story.sponsored && story.readingTime == "4 minute read")
    #expect(story.summary == "An editor’s take & caveat.")
    #expect(story.url?.absoluteString == "https://example.org/lab?utm_source=tldr")
    #expect(issue.sections[1].stories[0].readingTime.isEmpty)
    var article = headline
    article.link = "https://example.org/wrong"
    await #expect(throws: FeedError.self) { try await client.newsletterIssue(of: article) }
    article.id = "error"
    await #expect(throws: FeedError.self) { try await client.newsletterIssue(of: article) }
}

private func snapshot(_ rows: [Article]) -> SyncResponse {
    let feeds = Set(rows.map(\.subscriptionId)).map {
        var feed = Subscription(id: $0, title: $0, folder: "News", xmlUrl: "https://example.org/\($0)", htmlUrl: "")
        feed.kind = "rss"
        return feed
    }
    return SyncResponse(epoch: "library", cursor: 1, reset: true, subscriptions: feeds, articles: rows)
}

@Test func newsletterOfflineRefreshAndLibraryBoundary() async throws {
    var library = Library()
    var response = snapshot([headline, Article(id: "other", subscriptionId: "ordinary", title: "Lab",
        link: "https://EXAMPLE.org/lab", timestamp: 200, isRead: true)])
    library.merge(response)
    #expect(library.issueCandidates().isEmpty)
    library.setDownloadsIssues(true, feed: "digest")
    #expect(library.issueCandidates().map(\.id) == [headline.id])
    let issue = try JSONDecoder().decode(NewsletterIssue.self, from: Data(fixture.utf8))
    library.storeIssue(issue, for: headline)
    let story = issue.sections[0].stories[0]
    #expect(library.readNewsletterLinks.contains(story.id))
    library.toggleNewsletterSave(story)
    library.openedNewsletterStory(issue.sections[1].stories[0])
    library.merge(response)
    let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    try await LibraryFile(folder: folder).save(library)
    let restored = await LibraryFile(folder: folder).load()
    library = try #require(restored)
    #expect(library.downloadsIssues("digest"))
    #expect(library.newsletterIssue("issue")?.sections.count == 2)
    #expect(library.articles.count == 2 && library.issueCandidates().isEmpty)
    #expect(library.readNewsletterLinks.contains("https://example.org/more"))
    #expect(library.savedNewsletterStories.map(\.id) == [story.id])
    #expect(library.pending.isEmpty)
    var disabled = library
    disabled.setDownloadsIssues(false, feed: "digest")
    #expect(disabled.newsletterIssue("issue") == nil && disabled.issueCandidates().isEmpty)
    disabled.toggleNewsletterSave(story)
    #expect(disabled.savedNewsletterStories.isEmpty)
    response.epoch = "rebuilt"
    library.leavePendingBehind(for: response, sameAddress: true)
    library.merge(response)
    #expect(library.savedNewsletterStories.map(\.id) == [story.id])
    response.epoch = "other"
    library.leavePendingBehind(for: response, sameAddress: false)
    library.merge(response)
    #expect(!library.downloadsIssues("digest"))
    #expect(library.savedNewsletterStories.isEmpty && library.newsletterIssue("issue") == nil)
    #expect(!library.readNewsletterLinks.contains("https://example.org/more"))
}

@Test func boundedNewsletterDownloads() {
    var library = Library()
    var rows: [Article] = []
    for feed in ["a", "b", "c", "ordinary"] {
        for number in 1...10 {
            rows.append(Article(id: "\(feed)\(number)", subscriptionId: feed, title: "Issue",
                                link: "https://example.org/\(feed)/\(number)", timestamp: Int64(number)))
        }
    }
    library.merge(snapshot(rows))
    for feed in ["a", "b", "c"] { library.setDownloadsIssues(true, feed: feed) }
    let candidates = library.issueCandidates()
    #expect(candidates.count == 8)
    #expect(library.issueCandidates(excluding: Set(candidates.map(\.id))).count == 1)
    #expect(candidates.allSatisfy { $0.timestamp >= 8 && $0.subscriptionId != "ordinary" })
}


@Test func inboxAndMonitorAreNotRSSIssues() {
    var library = Library()
    var response = snapshot([headline])
    for kind in ["newsletter", "monitor", "website"] {
        response.subscriptions[0].kind = kind
        library.merge(response)
        library.setDownloadsIssues(true, feed: "digest")
        #expect(!library.downloadsIssues("digest"))
        #expect(library.issueCandidates().isEmpty)
    }
}
