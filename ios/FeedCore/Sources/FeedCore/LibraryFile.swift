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
    private let fullTextFolder: URL
    private let writeFullText: @Sendable (Data, URL) throws -> Void

    private struct CachedArticle: Codable {
        let epoch: String
        let link: String
        let text: FullText
    }

    public init(folder: URL) {
        self.init(folder: folder, writeFullText: { try $0.write(to: $1, options: .atomic) })
    }

    init(folder: URL, writeFullText: @escaping @Sendable (Data, URL) throws -> Void) {
        self.writeFullText = writeFullText
        libraryURL = folder.appending(path: "library.json")
        contentFolder = folder.appending(path: "content")
        fullTextFolder = folder.appending(path: "full-text")
        try? FileManager.default.createDirectory(at: fullTextFolder, withIntermediateDirectories: true)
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

    private func fullTextURL(_ id: String) -> URL {
        fullTextFolder.appending(component: "\(id).json")
    }

    public func fullText(of article: Article, epoch: String) -> FullText? {
        guard let data = try? Data(contentsOf: fullTextURL(article.id)),
            let copy = try? JSONDecoder().decode(CachedArticle.self, from: data),
            copy.epoch == epoch, copy.link == article.link
        else { return nil }
        return copy.text
    }

    /// Never replace a good copy with an empty response or a late background download.
    @discardableResult
    public func saveFullText(_ text: FullText, of article: Article, epoch: String) throws -> FullText {
        guard !text.version.isEmpty, !text.html.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw FeedError.server("No readable text was found.")
        }
        if let saved = fullText(of: article, epoch: epoch), saved.extractedAt > text.extractedAt { return saved }
        let copy = CachedArticle(epoch: epoch, link: article.link, text: text)
        try writeFullText(JSONEncoder().encode(copy), fullTextURL(article.id))
        return text
    }

    /// Reader-only fallback. Background downloads still require a successful write.
    public func fullTextForReading(
        _ text: FullText, of article: Article, epoch: String
    ) throws -> (text: FullText, savedOffline: Bool) {
        try Task.checkCancellation()
        do {
            return (try saveFullText(text, of: article, epoch: epoch), true)
        } catch let error where error is CocoaError || error is POSIXError {
            try Task.checkCancellation()
            return (text, false)
        }
    }

    public func downloadFullText(
        _ articles: [Article], epoch: String, fetch: @Sendable (String) async throws -> FullText
    ) async {
        for article in articles {
            if Task.isCancelled { return }
            guard let version = article.fullTextVersion,
                fullText(of: article, epoch: epoch)?.version != version else { continue }
            do {
                let text = try await fetch(article.id)
                try Task.checkCancellation()
                try saveFullText(text, of: article, epoch: epoch)
            } catch let error as FeedError where !error.affectsEveryRequest {
                continue
            } catch {
                return
            }
        }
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
        removeContent(in: contentFolder, except: articleIds)
        removeContent(in: fullTextFolder, except: articleIds)
    }

    private func removeContent(in folder: URL, except articleIds: Set<String>) {
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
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
