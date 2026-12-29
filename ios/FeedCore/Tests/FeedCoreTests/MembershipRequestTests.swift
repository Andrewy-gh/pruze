import Foundation
import Testing
import Synchronization

#if canImport(FoundationNetworking)
    import FoundationNetworking
#endif

@testable import FeedCore

private final class MembershipServer: URLProtocol {
    static let methods = Mutex<[String]>([])

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        Self.methods.withLock { $0.append(request.httpMethod ?? "") }
        let url = request.url!
        var data = Data()
        switch (request.httpMethod, url.path) {
        case ("GET", "/api/subscriptions"):
            data = Data("""
                {"subscriptions":[{"id":"shared","title":"Feed","folder":"Tech","folders":["Tech","Art","New","Café","Cafe\u{301}"],"xmlUrl":"","htmlUrl":"","error":""},
                {"id":"last","title":"Only","folder":"Tech","xmlUrl":"","htmlUrl":"","error":""}]}
                """.utf8)
        case ("PATCH", "/api/subscriptions/shared"), ("PATCH", "/api/subscriptions/edit"), ("POST", "/api/subscriptions"):
            let stream = request.httpBodyStream ?? InputStream(data: request.httpBody ?? Data())
            stream.open()
            defer { stream.close() }
            let body = try? JSONSerialization.jsonObject(with: stream)
            if request.httpMethod == "POST" {
                let fields = body as? [String: String]
                #expect(fields?["folder"] == "Tech")
                #expect(fields?["xmlUrl"] == "https://example.com/shared")
            } else if url.lastPathComponent == "edit" {
                #expect(body as? [String: String] == ["title": "New title"])
            } else {
                let names = (body as? [String: [String]])?["folders"] ?? []
                let expected = ["Art", "New", "Café", "Cafe\u{301}"]
                #expect(names.map { Data($0.utf8) } == expected.map { Data($0.utf8) })
            }
        case ("DELETE", "/api/subscriptions/everywhere"):
            break
        default:
            Issue.record("Unexpected subscription request: \(request)")
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                            cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
}

@Test func removingMembershipPreservesOtherFoldersAndNeverDeletesLast() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MembershipServer.self]
    let connection = try #require(ServerConnection(address: "https://example.com", token: ""))
    let client = FeedClient(connection: connection, session: URLSession(configuration: config))
    try await client.remove("shared", from: "Tech")
    await #expect(throws: FeedError.self) { try await client.remove("last", from: "Tech") }
    try await client.update("edit", title: "New title", folder: nil)
    let existing = FeedCandidate(title: "Feed", xmlUrl: "https://example.com/shared", htmlUrl: "")
    try await client.subscribe(to: existing, folder: "Tech")
    try await client.unsubscribe("everywhere")
    let methods = MembershipServer.methods.withLock { $0 }
    #expect(methods == ["GET", "PATCH", "GET", "PATCH", "POST", "DELETE"])
}
