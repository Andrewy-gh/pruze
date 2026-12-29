#if canImport(ImageIO)
import CryptoKit
import Foundation
import ImageIO

public actor Favicons {
    public static let shared = Favicons()
    private let memory = NSCache<NSString, Entry>()
    private let directory: URL?
    private var files: [URL]?
    private let now: @Sendable () -> Date
    private var pending: [String: Task<CGImage?, Never>] = [:]
    private var waiting: [CheckedContinuation<Void, Never>] = []

    private final class Entry {
        let image: CGImage?
        let expires: Date

        init(_ image: CGImage?, until expires: Date) {
            self.image = image
            self.expires = expires
        }
    }

    init(
        directory: URL? = URL.cachesDirectory.appending(path: "Favicons"),
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.directory = directory
        self.now = now
        memory.countLimit = 256
        memory.totalCostLimit = 4 * 1024 * 1024
    }

    static func iconHost(for address: String) -> String? {
        guard let components = URLComponents(string: address),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              components.user == nil,
              components.password == nil,
              components.port == nil || components.port == (scheme == "http" ? 80 : 443),
              let host = components.host?.lowercased(),
              host.contains("."),
              !host.hasPrefix("["),
              !isIPv4Literal(host) else { return nil }
        return host
    }

    private static func isIPv4Literal(_ host: String) -> Bool {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        return parts.count == 4 && parts.allSatisfy { part in
            guard !part.isEmpty, let value = Int(part) else { return false }
            return (0...255).contains(value)
        }
    }

    public func image(for feed: Subscription, client: FeedClient) async -> CGImage? {
        guard let host = Self.iconHost(for: feed.htmlUrl.isEmpty ? feed.xmlUrl : feed.htmlUrl) else { return nil }
        // Scope shared icons to one server account without storing credentials in the cache.
        let identity = [client.connection.url.absoluteString, client.connection.token, host].joined(separator: "\n")
        let key = SHA256.hash(data: Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
        if let hit = memory.object(forKey: key as NSString), hit.expires > now() { return hit.image }
        // Skip cold loads for rows that disappear during a fast scroll.
        do { try await Task.sleep(for: .milliseconds(100)) } catch { return nil }
        return await image(key: key) {
            try await client.favicon(feed.id)
        }
    }

    func image(key: String, fetch: @escaping @Sendable () async throws -> Data) async -> CGImage? {
        if let hit = memory.object(forKey: key as NSString), hit.expires > now() {
            return hit.image
        }
        // Serve fresh disk entries immediately without waiting on network concurrency slots.
        let saved = readRecord(for: key)
        if let saved, saved.expires > now() {
            return remember(Self.thumbnail(saved.data), for: key, until: saved.expires)
        }
        while true {
            if Task.isCancelled {
                resumeNext()
                return nil
            }
            if let hit = memory.object(forKey: key as NSString), hit.expires > now() {
                resumeNext()
                return hit.image
            }
            if let task = pending[key] {
                resumeNext()
                return await task.value
            }
            if pending.count < 4 { break }
            await withCheckedContinuation { waiting.append($0) }
        }
        let task = Task { await load(key: key, saved: saved, fetch: fetch) }
        pending[key] = task
        defer {
            pending[key] = nil
            resumeNext()
        }
        return await task.value
    }

    private func resumeNext() {
        if pending.count < 4, !waiting.isEmpty { waiting.removeFirst().resume() }
    }

    private struct Record: Codable {
        let data: Data
        let expires: Date
    }

    private func recordURL(for key: String) -> URL? {
        directory?.appending(path: key + ".icon")
    }

    private func readRecord(for key: String) -> Record? {
        recordURL(for: key)
            .flatMap { try? Data(contentsOf: $0) }
            .flatMap { try? PropertyListDecoder().decode(Record.self, from: $0) }
    }

    @discardableResult
    private func remember(_ image: CGImage?, for key: String, until date: Date) -> CGImage? {
        let cost = image.map { $0.bytesPerRow * $0.height } ?? 0
        memory.setObject(Entry(image, until: date), forKey: key as NSString, cost: cost)
        return image
    }

    // Keep at most 256 bounded records, including misses. Enumerate only on the first write.
    private func save(_ record: Record, to file: URL) throws {
        let manager = FileManager.default
        let folder = file.deletingLastPathComponent()
        if files == nil {
            try manager.createDirectory(at: folder, withIntermediateDirectories: true)
            files = try manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
                .filter { $0.pathExtension == "icon" }
        }
        files?.removeAll { $0 == file }
        while let entries = files, entries.count >= 256 {
            try? manager.removeItem(at: entries[0])
            files?.removeFirst()
        }
        try PropertyListEncoder().encode(record).write(to: file, options: .atomic)
        files?.append(file)
    }

    private func load(key: String, saved: Record?, fetch: @Sendable () async throws -> Data) async -> CGImage? {
        let file = recordURL(for: key)
        let existing = saved ?? readRecord(for: key)
        let oldImage = existing.flatMap { Self.thumbnail($0.data) }
        if let existing, existing.expires > now() {
            return remember(oldImage, for: key, until: existing.expires)
        }
        do {
            let data = try await fetch()
            let image = Self.thumbnail(data)
            let expires = now().addingTimeInterval(image == nil ? 6 * 3600 : 7 * 86400)
            let bytes = image == nil ? Data() : data
            if let file { try? save(Record(data: bytes, expires: expires), to: file) }
            return remember(image, for: key, until: expires)
        } catch {
            // Offline or upstream failure. Leave the last successful disk entry intact.
            return remember(oldImage, for: key, until: now().addingTimeInterval(300))
        }
    }

    static func thumbnail(_ data: Data) -> CGImage? {
        guard !data.isEmpty, data.count <= 128 * 1024,
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetCount(source) <= 32,
              let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = info[kCGImagePropertyPixelWidth] as? Int, width <= 1024,
              let height = info[kCGImagePropertyPixelHeight] as? Int, height <= 1024 else { return nil }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: 60,
            kCGImageSourceShouldCacheImmediately: true
        ] as CFDictionary)
    }
}
#endif
