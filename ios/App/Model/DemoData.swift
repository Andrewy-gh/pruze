#if DEBUG
    import FeedCore
    import Foundation

    /// Sample content for screenshots and UI tests, started with the `-demo` launch argument.
    enum DemoData {
        static let content = """
            <p>The first version of anything is a guess. The useful question is how quickly the guess meets something real.</p>
            <h2>Start with the decision</h2>
            <p>Put the object, the fact that changes the decision and the next action together. See <a href="https://example.com/more">the longer explanation</a>.</p>
            <blockquote>A card is useful if it groups something you can act on by itself.</blockquote>
            <pre><code>let answer = try await question.ask()</code></pre>
            <p>Then try it with a long name, a missing picture and no connection.</p>
            """

        // The server has edited the headline but hasn't seen the offline save yet.
        static func incrementalUpdate(for article: Article, in library: Library) -> SyncResponse {
            var remote = article
            remote.title = "The second draft revisited"
            remote.isSaved = false
            remote.savedAt = 0
            return SyncResponse(
                epoch: library.epoch, cursor: library.cursor + 1, reset: false,
                lastRefreshAt: library.lastRefreshAt, subscriptions: library.subscriptions,
                boards: library.boards, favorites: library.favorites.compactMap(\.favoriteKey),
                articles: [remote])
        }

        static var library: Library {
            let feeds = [
                ("f1", "Interface Notes", "Design"), ("f2", "The Slow Build", "Design"),
                ("f3", "Compiler Weekly", "Tech"),
                ("f4", "A Feed With a Remarkably Long Name That Has to Wrap Somewhere", "Tech"),
                ("f5", "Corner Table", "Food"),
            ].map {
                Subscription(
                    id: $0.0, title: $0.1, folder: $0.2, xmlUrl: "https://example.com/\($0.0)", htmlUrl: "https://example.com",
                    error: $0.0 == "f3" ? "The site answered with HTTP 503." : "", updatedAt: 1_790_000_000_000,
                    folders: $0.0 == "f1" ? ["Design", "Tech"] : [])
            }
            let channel = Subscription(
                id: "f6", title: "Tiny Kitchens", folder: "Video",
                xmlUrl: "https://www.youtube.com/feeds/videos.xml?channel_id=demo", htmlUrl: "https://www.youtube.com")
            let short = Article(
                id: "short", subscriptionId: channel.id, feedTitle: channel.title, title: "One pan in thirty seconds",
                link: "https://www.youtube.com/shorts/demo",
                timestamp: Date.now.addingTimeInterval(-20 * 3600).milliseconds)
            let titles = [
                "Why the second draft is the honest one", "Small type, large consequences",
                "What a queue teaches you about interfaces", "Incremental builds, explained with a kitchen",
                "Release notes nobody reads, and one that everybody did",
                "An unusually long headline about type checking, inference and the many ways a sentence can refuse to end",
                "Eleven soups for the shortest days", "The case for a smaller menu",
            ]
            let articles = (0..<40).map { index in
                let feed = feeds[index % feeds.count]
                return Article(
                    id: "a\(index)", subscriptionId: feed.id, feedTitle: feed.title, title: titles[index % titles.count],
                    link: "https://example.com/\(index)",
                    summary:
                        "A short preview that says what the article is about, so you can decide whether to open it now, save it or move on.",
                    author: "Sam Rivera", image: "",
                    timestamp: Date.now.addingTimeInterval(-Double(index) * 2700 - 600).milliseconds,
                    isRead: index % 7 == 3, isSaved: index % 9 == 2, readAt: index % 7 == 3 ? 1000 + Int64(index) : 0,
                    savedAt: index % 9 == 2 ? 1000 + Int64(index) : 0,
                    highlights: index == 0 ? ["how quickly the guess meets something real. Start with the decision"] : [],
                    boardIds: index % 11 == 0 ? ["b1"] : [])
            }
            var library = Library()
            library.merge(
                SyncResponse(
                    epoch: "demo", cursor: 1, reset: true, lastRefreshAt: Date.now.milliseconds, subscriptions: feeds + [channel],
                    boards: [Board(id: "b1", title: "Portfolio ideas")],
                    favorites: ["feed:f3", "folder:Design"], articles: articles + [short]))
            return library
        }
    }
#endif
