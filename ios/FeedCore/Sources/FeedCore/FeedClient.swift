import Foundation

#if canImport(FoundationNetworking)
    import FoundationNetworking
#endif

public struct ServerConnection: Equatable, Sendable {
    public var url: URL
    public var token: String

    /// Accepts what people type, such as `mac.local:4173` or a full address.
    public init?(address: String, token: String) {
        var text = address.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.contains("://") {
            let host = text.split(whereSeparator: { $0 == ":" || $0 == "/" }).first.map(String.init) ?? ""
            let isLocal = host.hasSuffix(".local") || !host.contains(".") || host.allSatisfy { $0.isNumber || $0 == "." }
            text = (isLocal ? "http://" : "https://") + text
        }
        while text.hasSuffix("/") { text.removeLast() }
        guard let url = URL(string: text), ["http", "https"].contains(url.scheme?.lowercased()),
            url.host()?.isEmpty == false
        else { return nil }
        self.url = url
        self.token = token.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

public struct FeedCandidate: Codable, Hashable, Identifiable, Sendable {
    public var title: String
    public var xmlUrl: String
    public var htmlUrl: String
    public var id: String { xmlUrl }
}

public enum FeedError: LocalizedError, Equatable {
    case unreachable
    case unauthorized
    case server(String)

    /// Whether other requests would fail the same way.
    public var affectsEveryRequest: Bool {
        switch self {
        case .unreachable, .unauthorized: true
        case .server: false
        }
    }

    public var errorDescription: String? {
        switch self {
        case .unreachable: "Your server can’t be reached. Check that it is running and that this device is on the same network."
        case .unauthorized: "Your server refused the access token. Check it in Settings."
        case .server(let message): message
        }
    }
}

public struct FeedClient: Sendable {
    public var connection: ServerConnection
    private let session: URLSession

    public init(connection: ServerConnection, session: URLSession = .shared) {
        self.connection = connection
        self.session = session
    }

    public func sync(epoch: String, cursor: Int) async throws -> SyncResponse {
        try await get(
            "api/sync",
            query: [URLQueryItem(name: "epoch", value: epoch), URLQueryItem(name: "cursor", value: String(cursor))]
        )
    }

    /// Returns the IDs of actions the server refused. Sending those again would not help.
    @discardableResult
    public func send(_ actions: [SyncAction]) async throws -> Set<String> {
        // Older servers don't name the actions they refuse.
        struct Result: Decodable { var rejectedIds: Set<String>? }
        let data = try await perform("POST", "api/actions", body: ["actions": actions])
        return try decode(Result.self, from: data).rejectedIds ?? []
    }

    /// Asks the server to fetch every feed, or only `feeds` however recently they were tried.
    /// It answers at once; `sync` reports progress.
    public func refresh(feeds: [String]? = nil) async throws {
        try await perform("POST", "api/refresh", body: feeds.map { ["feeds": $0] } ?? [:])
    }

    public func newsletterIssue(of article: Article) async throws -> NewsletterIssue {
        let data = try await perform("POST", "api/articles/\(article.id)/newsletter-issue", body: [String: String]())
        let issue = try decode(NewsletterIssue.self, from: data)
        guard issue.link == article.link, issue.sections.contains(where: { !$0.stories.isEmpty }),
            issue.sections.allSatisfy({ $0.stories.allSatisfy { $0.url != nil } })
        else { throw FeedError.server("Issue unavailable.") }
        return issue
    }

    public func content(of articleId: String) async throws -> String {
        struct Content: Decodable { var html: String }
        let content: Content = try await get("api/articles/\(articleId)/content")
        return content.html
    }

    /// GET never initiates extraction. Only the visible reader can ask for a POST.
    public func cachedFullText(of id: String) async throws -> FullText {
        try await get("api/articles/\(id)/full-text")
    }

    public func loadFullText(of id: String, refresh: Bool = false) async throws -> FullText {
        let body: [String: Bool] = refresh ? ["force": true] : [:]
        let data = try await perform("POST", "api/articles/\(id)/full-text", body: body)
        return try decode(FullText.self, from: data)
    }

    public func setAlwaysFetchFullText(_ enabled: Bool, for id: String) async throws {
        try await perform("PATCH", "api/subscriptions/\(id)", body: ["alwaysFetchFullText": enabled])
    }

    func favicon(_ id: String) async throws -> Data {
        try await data(for: request("GET", "api/subscriptions/\(id)/favicon"))
    }

    public func discover(_ address: String) async throws -> [FeedCandidate] {
        struct Result: Decodable { var feeds: [FeedCandidate] }
        let result: Result = try await get("api/discover", query: [URLQueryItem(name: "url", value: address)])
        return result.feeds
    }

    public func subscribe(to feed: FeedCandidate, folder: String) async throws {
        try await perform(
            "POST", "api/subscriptions",
            body: ["title": feed.title, "xmlUrl": feed.xmlUrl, "htmlUrl": feed.htmlUrl, "folder": folder]
        )
    }

    public func update(_ subscriptionId: String, title: String, folder: String?) async throws {
        var body = ["title": title]
        // A single folder replaces only the primary. Omit it for title-only edits.
        body["folder"] = folder
        try await perform("PATCH", "api/subscriptions/\(subscriptionId)", body: body)
    }

    public func remove(_ subscriptionId: String, from folder: String) async throws {
        // PATCH replaces the whole list. Include changes made since our last sync.
        // Keep the server's exact spellings here. Swift String equality groups
        // canonically equivalent names in the UI, but the server stores both.
        struct Membership: Decodable {
            var id: String
            var folder: String
            var folders: [String]?
        }
        struct Result: Decodable { var subscriptions: [Membership] }
        let current: Result = try await get("api/subscriptions")
        guard let feed = current.subscriptions.first(where: { $0.id == subscriptionId }) else { return }
        let names = feed.folders ?? [feed.folder]
        let remaining = names.filter { !$0.utf8.elementsEqual(folder.utf8) }
        guard remaining.count < names.count else { return }
        guard !remaining.isEmpty else {
            throw FeedError.server("This is the last folder. Unfollow the feed to remove it everywhere.")
        }
        try await perform("PATCH", "api/subscriptions/\(subscriptionId)", body: ["folders": remaining])
    }

    public func unsubscribe(_ subscriptionId: String) async throws {
        try await perform("DELETE", "api/subscriptions/\(subscriptionId)", body: [String: String]())
    }

    public func renameFolder(_ from: String, to: String) async throws {
        try await perform("POST", "api/folders/rename", body: ["from": from, "to": to])
    }

    /// Unfollows only feeds with no other folder.
    public func deleteFolder(_ folder: String) async throws {
        try await perform("POST", "api/folders/delete", body: ["folder": folder])
    }

    public func exportOPML() async throws -> Data {
        try await data(for: request("GET", "api/opml"))
    }

    /// Returns how many new subscriptions were added.
    public func importOPML(_ opml: String) async throws -> Int {
        struct Result: Decodable { var added: Int }
        let data = try await perform("POST", "api/opml", body: ["opml": opml])
        return try decode(Result.self, from: data).added
    }

    // MARK: Requests

    private func get<T: Decodable>(_ path: String, query: [URLQueryItem] = []) async throws -> T {
        try decode(T.self, from: await data(for: request("GET", path, query: query)))
    }

    @discardableResult
    private func perform(_ method: String, _ path: String, body: some Encodable) async throws -> Data {
        var request = request(method, path)
        request.httpBody = try JSONEncoder().encode(body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return try await data(for: request)
    }

    func request(_ method: String, _ path: String, query: [URLQueryItem] = []) -> URLRequest {
        var url = connection.url.appending(path: path)
        if !query.isEmpty {
            url.append(queryItems: query)
            // Servers read a bare + in a query as a space, and URLQueryItem leaves it bare.
            if var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) {
                parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
                url = parts.url ?? url
            }
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        request.httpMethod = method
        if !connection.token.isEmpty {
            request.setValue("Bearer \(connection.token)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    private func data(for request: URLRequest) async throws -> Data {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch let error as URLError {
            if error.code == .cancelled { throw CancellationError() }
            throw FeedError.unreachable
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 { throw FeedError.unauthorized }
        guard (200..<300).contains(status) else {
            struct Failure: Decodable { var error: String }
            let failure = try? JSONDecoder().decode(Failure.self, from: data)
            throw FeedError.server(failure?.error ?? "The server answered with an error (\(status)).")
        }
        return data
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw FeedError.server("This address answered, but not as a feed server. Check it in Settings.")
        }
    }
}

/// Keep individual PATCH failures separate from a failed library exchange.
public struct FullTextPreferenceSync: Sendable {
    private var failures: [String: (enabled: Bool, error: FeedError)] = [:]

    public init() {}

    /// Only successful PATCHes can be confirmed against the current local edit.
    public mutating func send(_ enabled: Bool, for id: String, using client: FeedClient) async throws -> Bool {
        // Skip an unchanged rejected edit while polling, but send a new choice.
        guard failures[id]?.enabled != enabled else { return false }
        failures[id] = nil
        do {
            try await client.setAlwaysFetchFullText(enabled, for: id)
            return true
        } catch let error as FeedError where !error.affectsEveryRequest {
            failures[id] = (enabled, error)
            return false
        }
    }

    /// A removed subscription loses its queued edit during merge.
    public func merge(_ response: SyncResponse, into library: inout Library) -> FeedError? {
        library.merge(response)
        return failures.first { library.pendingFullText[$0.key] == $0.value.enabled }?.value.error
    }
}
