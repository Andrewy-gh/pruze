import Foundation
import Testing

@testable import FeedCore

private let now = Date(timeIntervalSince1970: 1_780_000_000)
private let url = "https://example.com/post?id=42"

private func item(_ id: String, _ link: String, age: Double = 1) -> Article {
    Article(id: id, subscriptionId: id, title: id, link: link, timestamp: now.addingTimeInterval(-age).milliseconds)
}

private func response(_ items: [Article]) -> SyncResponse {
    let feeds = ["a", "b", "c", "d"].map {
        Subscription(id: $0, title: $0, folder: $0 == "c" ? "Art" : "Tech",
            xmlUrl: "https://example.com/feed", htmlUrl: "https://example.com/home")
    }
    return SyncResponse(epoch: "e", cursor: 1, reset: true, subscriptions: feeds, articles: items)
}

private let variants = [
    item("a", url + "&utm_source=one", age: 30),
    item("b", "https://EXAMPLE.com:443/post?fbclid=two&id=42", age: 20),
    item("c", url + "&gclid=three"),
]

@Test func groupsAfterFilteringAndKeepsOriginalChronology() {
    var library = Library()
    library.merge(response(variants + [item("d", url + "0", age: 10)]))
    let stories = library.stories(in: .all, unreadOnly: true, now: now)
    #expect(stories.map(\.id) == ["d", "a"])
    #expect(stories.last?.sources.map(\.link) == variants.map(\.link))
    #expect(library.stories(in: .folder("Tech")).last?.sources.map(\.id) == ["a", "b"])
    #expect(library.articles(in: .feed("b")).first?.link == variants[1].link)
    #expect(library.subscriptions.count == 4)
    let counts = library.unreadCounts(now: now)
    #expect(counts.total == 2)
    #expect(counts.byFolder == ["Tech": 2, "Art": 1])
    #expect(counts.byFeed["b"] == 1)
}

@Test func offlineReadSurvivesReplayAndConfirmationWithoutSharingNotesOrSaves() throws {
    var library = Library()
    library.merge(response(variants))
    library.perform([.note("b", "keep"), .saved("c", true), .read("a", true, at: now)])
    library = try JSONDecoder().decode(Library.self, from: JSONEncoder().encode(library))
    library.merge(response(variants + [item("d", url)]))
    #expect(library.articles.values.allSatisfy { $0.isRead })
    #expect(library.pending.filter { $0.kind == .read }.compactMap(\.articleId) == ["a", "b", "c"])
    #expect(Set(library.pending.map(\.id)).count == 5)
    let confirmed = variants.compactMap { library.articles[$0.id] }
    library.confirm(library.pending)
    library.merge(response(confirmed + [item("d", url)]))
    #expect(library.unreadCounts(now: now).total == 0)
    #expect(library.articles(in: .annotated).map(\.note) == ["keep"])
    #expect(library.articles(in: .readLater).map(\.id) == ["c"])
    library.perform([.read("c", false)])
    #expect(library.articles.values.allSatisfy { !$0.isRead })
}

@Test func separationPersistsAndStopsSharingReadChanges() throws {
    var library = Library()
    library.merge(response(variants))
    library.separateStory("b")
    library = try JSONDecoder().decode(Library.self, from: JSONEncoder().encode(library))
    library.merge(response(variants))
    library.perform([.read("a", true)])
    #expect(library.stories(in: .all).count == 3)
    #expect(library.unreadCounts(now: now).total == 2)
}

@Test func ambiguousLinksAndNewsletterIssuesStayIndependent() {
    var library = Library()
    for link in ["", "/relative", "https://example.com/?utm_medium=rss", "https://example.com/home",
        "https://example.com/feed", "https://user@example.com/story", "mailto:a@example.com"] {
        library.merge(response([item("a", link), item("b", link)]))
        #expect(library.stories(in: .all).count == 2)
    }
    var issue = item("b", url)
    issue.subscriptionId = "a"
    library.merge(response([item("a", url), issue, item("c", url)]))
    #expect(library.stories(in: .all).count == 3)
    var mail = response(variants)
    mail.subscriptions[0].kind = "newsletter"
    mail.subscriptions[1].xmlUrl = "https://inbox.invalid/xyz"
    library.merge(mail)
    library.perform([.read("a", true)])
    #expect(library.stories(in: .all, unreadOnly: true, now: now).count == 2)
    #expect(LinkIdentity(variants[0].link) == LinkIdentity(url))
    #expect(LinkIdentity(url + "#one") != LinkIdentity(url + "#two"))
}

@Test func newSyndicationDoesNotReviveExpiredStory() {
    var library = Library()
    library.merge(response([item("a", url, age: 31 * 86400), item("b", url)]))
    #expect(library.stories(in: .all, unreadOnly: true, now: now).isEmpty)
    #expect(library.unreadCounts(now: now).total == 0)
}

@Test func bulkReadAndUndoReplayOncePerSource() {
    var library = Library()
    library.merge(response(variants))
    library.perform(variants.map { .read($0.id, true, at: now) })
    #expect(library.pending.count == 3)
    library.perform([.restoreUnread(variants[0])])
    library.merge(response(variants + [item("d", url)]))
    #expect(library.pending.count == 6)
    #expect(library.articles.values.allSatisfy { !$0.isRead && $0.readAt == 0 })
    #expect(library.unreadCounts(now: now).total == 1)
}

@Test func mostRecentRemoteDecisionWinsAcrossCopies() {
    var library = Library()
    var items = variants
    items[0].isRead = true
    items[0].readAt = 10
    library.merge(response(items))
    #expect(library.articles.values.allSatisfy { $0.isRead })
    items[1].readAt = 20
    library.merge(response(items))
    #expect(library.articles.values.allSatisfy { !$0.isRead && $0.readAt == 20 })
    #expect(library.pending.isEmpty)
}

@Test func eligibleSiblingKeepsOneExpiredStoryVisibleAfterFiltering() throws {
    let old = [item("a", url, age: 60 * 86400), item("b", url, age: 50 * 86400), item("c", url, age: 40 * 86400)]
    var snapshot = response(old)
    snapshot.favorites = ["feed:c"]
    var library = Library()
    library.merge(snapshot, now: now)
    #expect(library.unreadCounts(now: now).total == 1)
    #expect(library.unreadCounts(now: now).byFolder == ["Art": 1])
    #expect(library.articles(in: .all, unreadOnly: true, streamFilter: .favorites, now: now).map(\.id) == ["c"])
    library.setBandOverride(.occasional, for: "b", now: now)
    library.setBandOverride(.high, for: "a", now: now)
    let latest = library.stories(in: .all, unreadOnly: true, now: now)
    #expect(latest.map(\.id) == ["a"])
    #expect(latest.first?.sources.count == 3)
    #expect(library.unreadCounts(now: now).total == 1)
    #expect(library.unreadCounts(now: now).byFolder == ["Art": 1, "Tech": 1])
    #expect(library.articles(in: .folder("Tech"), unreadOnly: true, now: now).map(\.id) == ["a"])
    #expect(library.articles(in: .all, unreadOnly: true, streamFilter: .band(.high), now: now).isEmpty)
    let quiet = library.stories(in: .all, unreadOnly: true, streamFilter: .quiet, now: now)
    #expect(quiet.first?.sources.map(\.id) == ["b"])
    let representative = try #require(latest.first?.article)
    #expect(!library.canMarkOnScroll(representative, in: .all, now: now))
    #expect(!library.canMarkOnScroll(old[2], in: .today, now: now))
    #expect(library.attribution(in: .folder("Tech"), streamFilter: .latest, now: now)(representative)?.sources.count == 2)
    #expect(library.attribution(in: .all, streamFilter: .band(.high), now: now)(representative) == nil)
    library.separateStory("a")
    #expect(library.canMarkOnScroll(representative, in: .all, now: now))
    #expect(library.unreadCounts(now: now).total == 2)
}

@Test func resetKeepsQuietCopyAndLocalSeparationAcrossOfflineSync() throws {
    var library = Library()
    library.merge(response(variants), now: now)
    library.setBandOverride(.occasional, for: "b", now: now)
    let revision = library.streamRevision
    library.merge(response([variants[0]]), now: now)
    #expect(library.streamRevision != revision)
    #expect(library.stories(in: .all).first?.sources.map(\.id) == ["a", "b"])
    #expect(!library.canMarkOnScroll(variants[0], in: .all, now: now))
    let reset = library.streamRevision
    library.separateStory("a")
    #expect(library.streamRevision != reset)
    library.perform([.read("a", true, at: now), .note("a", "offline")])
    library = try JSONDecoder().decode(Library.self, from: JSONEncoder().encode(library))
    library.merge(response(variants), now: now)
    #expect(library.articles["a"]?.note == "offline")
    #expect(library.articles["b"]?.isRead == false)
    #expect(library.articles(in: .all, unreadOnly: true, streamFilter: .quiet, now: now).map(\.id) == ["b"])
    #expect(library.stories(in: .all).count == 3)
    var other = response(variants)
    other.epoch = "other"
    library.leavePendingBehind(for: other, sameAddress: false)
    library.merge(other, now: now)
    #expect(library.stories(in: .all).count == 1)
    #expect(library.pending.isEmpty)
}

@Test func cappedResetReplacesReadStoryWithoutRevivingItOrItsOldRecord() {
    var library = Library()
    library.merge(response([variants[0]]), now: now)
    library.perform([.read("a", true, at: now)])
    library.confirm(library.pending)
    library.merge(response([variants[1]]), now: now)
    #expect(library.articles["a"] == nil)
    #expect(library.articles["b"]?.isRead == true)
    #expect(library.unreadCounts(now: now).total == 0)
    #expect(library.pending.isEmpty)
    var explicit = variants[2]
    explicit.readAt = now.milliseconds + 1
    library.merge(response([explicit]), now: now)
    #expect(library.articles["c"]?.isRead == false)
}

@Test func remoteUndoClearsProjectedReadsAfterReopening() throws {
    var library = Library()
    var items = variants
    items[0].isRead = true
    items[0].readAt = 100
    library.merge(response(items), now: now)
    library = try JSONDecoder().decode(Library.self, from: JSONEncoder().encode(library))
    var delta = response([variants[0]])
    delta.reset = false
    library.merge(delta, now: now)
    #expect(library.articles.values.allSatisfy { !$0.isRead && $0.readAt == 0 })
}

@Test func replacementReadSurvivesRepeatedCappedReset() throws {
    var library = Library()
    var read = variants[0]
    read.isRead = true
    read.readAt = 100
    library.merge(response([read]), now: now)
    library.merge(response([variants[1]]), now: now)
    library = try JSONDecoder().decode(Library.self, from: JSONEncoder().encode(library))
    library.merge(response([variants[1]]), now: now)
    #expect(library.articles["b"]?.isRead == true)
    var undo = response([variants[0]])
    undo.reset = false
    library.merge(undo, now: now)
    #expect(library.articles.values.allSatisfy { !$0.isRead && $0.readAt == 0 })
}

@Test func offlinePrefetchRetainsIndividualCopies() {
    var library = Library()
    let fresh = variants.map { item -> Article in
        var copy = item
        copy.timestamp = Date.now.milliseconds
        return copy
    }
    library.merge(response(fresh))
    #expect(Set(library.offlineCandidates().map(\.id)) == ["a", "b", "c"])
    #expect(library.offlineCandidates(unreadLimit: 2).count == 2)
}

@Test func pendingReplayDoesNotBecomeAnIndependentRead() {
    var library = Library()
    library.merge(response([variants[0]]), now: now)
    library.perform([.read("a", true, at: now)])
    library.merge(response(variants), now: now)
    library.confirm(library.pending)
    var undo = response([variants[0]])
    undo.reset = false
    library.merge(undo, now: now)
    #expect(library.unreadCounts(now: now).total == 1)
}

@Test func fullSnapshotUndoDoesNotInheritItsOwnRead() {
    var library = Library()
    var read = variants[0]
    read.isRead = true
    read.readAt = 100
    library.merge(response([read]), now: now)
    library.merge(response([variants[1]]), now: now)
    library.merge(response([variants[0]]), now: now)
    #expect(library.articles["a"]?.isRead == false)
}

@Test func separatingRestoresSourceStateImmediately() {
    var library = Library()
    var items = variants
    items[0].isRead = true
    items[0].readAt = 100
    library.merge(response(items), now: now)
    library.separateStory("a")
    #expect(library.unreadCounts(now: now).total == 2)
}

@Test func unknownDateCannotExpireDatedStory() {
    var items = variants
    items[0].timestamp = 0
    var library = Library()
    library.merge(response(items), now: now)
    #expect(library.articles(in: .all, unreadOnly: true, now: now).first?.id == "b")
    #expect(library.unreadCounts(now: now).total == 1)
    #expect(library.unreadCounts(now: now).byFolder["Tech"] == 1)
}
