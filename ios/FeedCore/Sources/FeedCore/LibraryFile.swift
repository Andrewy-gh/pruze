import Foundation

/// Article text saved for offline reading.
public struct SavedContent: Codable, Equatable, Sendable {
    public var html: String
    /// The article's `contentVersion` when this was saved.
    public var version: String?

    public init(html: String, version: String? = nil) {
        self.html = html
        self.version = version
    }
}

/// Saves the library and downloaded article text on the device.
public actor LibraryFile {
    private let libraryURL: URL
    private let contentFolder: URL

    public init(folder: URL) {
        libraryURL = folder.appending(path: "library.json")
        contentFolder = folder.appending(path: "content")
        try? FileManager.default.createDirectory(at: contentFolder, withIntermediateDirectories: true)
    }

    /// Returns nil when nothing was saved or it can't be read, in which case the app syncs from the start.
    public func load() -> Library? {
        guard let data = try? Data(contentsOf: libraryURL) else { return nil }
        var library = try? JSONDecoder().decode(Library.self, from: data)
        library?.rebuildStories()
        library?.updateHistory(now: .now)
        return library
    }

    public func save(_ library: Library) throws {
        try JSONEncoder().encode(library).write(to: libraryURL, options: .atomic)
    }

    public func content(of articleId: String) -> SavedContent? {
        guard let data = try? Data(contentsOf: contentURL(articleId)) else { return nil }
        return try? JSONDecoder().decode(SavedContent.self, from: data)
    }

    public func saveContent(_ content: SavedContent, of articleId: String) {
        try? JSONEncoder().encode(content).write(to: contentURL(articleId), options: .atomic)
    }

    /// Downloads the text of articles that have none, or an old version. One article that fails is
    /// skipped until next time, but a problem every article would have ends the run.
    public func download(_ articles: [Article], fetch: @Sendable (String) async throws -> String) async {
        for article in articles {
            if Task.isCancelled { return }
            if let saved = content(of: article.id), saved.version == article.contentVersion { continue }
            do {
                saveContent(SavedContent(html: try await fetch(article.id), version: article.contentVersion), of: article.id)
            } catch let error as FeedError where !error.affectsEveryRequest {
                continue
            } catch {
                return
            }
        }
    }

    /// Deletes downloaded text for articles the library no longer holds.
    public func removeContent(except articleIds: Set<String>) {
        let files = (try? FileManager.default.contentsOfDirectory(at: contentFolder, includingPropertiesForKeys: nil)) ?? []
        for file in files where !articleIds.contains(file.deletingPathExtension().lastPathComponent) {
            try? FileManager.default.removeItem(at: file)
        }
    }

    public func erase() {
        try? FileManager.default.removeItem(at: libraryURL)
        removeContent(except: [])
    }

    private func contentURL(_ articleId: String) -> URL {
        contentFolder.appending(path: "\(articleId).json")
    }
}
