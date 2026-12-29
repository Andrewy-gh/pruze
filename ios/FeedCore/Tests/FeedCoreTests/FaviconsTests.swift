#if canImport(ImageIO)
import Foundation
import ImageIO
import Testing
@testable import FeedCore

private func png(size: Int = 128) throws -> Data {
    let context = try #require(CGContext(data: nil, width: size, height: size, bitsPerComponent: 8,
        bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    let data = NSMutableData()
    let destination = try #require(CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil))
    CGImageDestinationAddImage(destination, try #require(context.makeImage()), nil)
    #expect(CGImageDestinationFinalize(destination))
    return data as Data
}

@Test func iconsAreDownsampledAndBounded() throws {
    let image = try #require(Favicons.thumbnail(png()))
    #expect(image.width == 60 && image.height == 60)
    #expect(Favicons.thumbnail(Data(repeating: 0, count: 131073)) == nil)
    #expect(try Favicons.thumbnail(png(size: 1025)) == nil)
    #expect(Favicons.thumbnail(Data("error".utf8)) == nil)
}

@Test func decodesPNGInsideICO() throws {
    let payload = try png(size: 32)
    var ico = Data([0, 0, 1, 0, 1, 0, 32, 32, 0, 0, 1, 0, 32, 0])
    withUnsafeBytes(of: UInt32(payload.count).littleEndian) { ico.append(contentsOf: $0) }
    ico.append(contentsOf: [22, 0, 0, 0])
    ico.append(payload)
    #expect(Favicons.thumbnail(ico) != nil)
}

@Test func diskCacheBoundsOldAndMissingSites() async throws {
    let directory = URL.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let cache = Favicons(directory: directory)
    for i in 0..<260 {
        _ = await cache.image(key: String(i)) { Data() }
    }
    #expect(try FileManager.default.contentsOfDirectory(atPath: directory.path).count == 256)
}

private actor Requests {
    var count = 0
    var active = 0
    var peak = 0
    func fetch() async throws -> Data {
        count += 1
        active += 1
        peak = max(peak, active)
        defer { active -= 1 }
        try await Task.sleep(for: .milliseconds(1))
        return Data()
    }
}

@Test func concurrentIconsShareWorkAndCacheMisses() async {
    let requests = Requests()
    let icons = Favicons(directory: nil)
    await withTaskGroup(of: Void.self) { group in
        for i in 0..<256 {
            group.addTask {
                _ = await icons.image(key: String(i % 192)) { try await requests.fetch() }
            }
        }
    }
    #expect(await requests.count == 192)
    #expect(await requests.peak <= 4)
}

@Test func diskIconsSurviveMemoryEvictionAndOfflineExpiry() async throws {
    let directory = URL.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let bytes = try png()
    let date = Date()
    let first = Favicons(directory: directory, now: { date })
    _ = await first.image(key: "site") { bytes }
    _ = await first.image(key: "missing") { Data() }
    let fresh = Favicons(directory: directory, now: { date.addingTimeInterval(60) })
    let cached = await fresh.image(key: "site") { Issue.record("unexpected fetch"); return Data() }
    #expect(cached != nil)
    _ = await fresh.image(key: "missing") { Issue.record("unexpected retry"); return Data() }
    let later = Favicons(directory: directory, now: { date.addingTimeInterval(8 * 86400) })
    let stale = await later.image(key: "site") { throw URLError(.notConnectedToInternet) }
    #expect(stale != nil)
    let recovered = await later.image(key: "missing") { bytes }
    #expect(recovered != nil)
}

@Test func iconHostMatchesProxyEligibility() {
    #expect(Favicons.iconHost(for: "https://Example.org/blog") == "example.org")
    #expect(Favicons.iconHost(for: "https://example.org:443/blog") == "example.org")
    #expect(Favicons.iconHost(for: "http://example.org:80/rss") == "example.org")
    #expect(Favicons.iconHost(for: "http://example.org/rss") == "example.org")
    #expect(Favicons.iconHost(for: "https://example.org:80/blog") == nil)
    #expect(Favicons.iconHost(for: "https://user@example.org") == nil)
    #expect(Favicons.iconHost(for: "https://example.org:8443") == nil)
    #expect(Favicons.iconHost(for: "http://127.0.0.1/rss") == nil)
    #expect(Favicons.iconHost(for: "file:///tmp/icon.png") == nil)
}

@Test func freshDiskIconsBypassNetworkConcurrencyGate() async throws {
    let directory = URL.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let bytes = try png()
    let date = Date()
    let seeder = Favicons(directory: directory, now: { date })
    _ = await seeder.image(key: "cached") { bytes }

    let icons = Favicons(directory: directory, now: { date.addingTimeInterval(60) })
    let gate = AsyncStream<Void>.makeStream()
    let blockers = (0..<4).map { idx in
        Task {
            _ = await icons.image(key: "slow-\(idx)") {
                for await _ in gate.stream { break }
                return Data()
            }
        }
    }
    try await Task.sleep(for: .milliseconds(30))
    let cached = await icons.image(key: "cached") { Issue.record("unexpected fetch"); return Data() }
    #expect(cached != nil)
    gate.continuation.finish()
    for task in blockers { _ = await task.value }
}
#endif
