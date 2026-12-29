package org.example.pruze

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class QueriesTest {
    private val day = 86_400_000L
    private val now = 100 * day
    private val source = Subscription(id = "a", folder = "News", folders = listOf("News", "Daily"))
    private val second = Subscription(id = "b", folder = "News")
    private val article = Article(id = "1", subscriptionId = "a", timestamp = now)
    private val short = article.copy(link = "https://m.youtube.com/shorts/example?feature=share")
    private fun library(vararg rows: Article) = Library(rows.toList(), listOf(source, second))

    @Test fun secondaryMembershipCountsOnceAndTracksSubscriptionOnlyChanges() {
        val initial = library(article, article.copy(id = "2", subscriptionId = "b"))
        val queries = Queries(initial, now = now)
        assertEquals(listOf("News", "Daily"), queries.folders.keys.toList())
        assertEquals(2, queries.count(Scope.All))
        assertEquals(2, queries.count(Scope.Folder("News")))
        assertEquals(1, queries.count(Scope.Folder("Daily")))
        assertEquals(listOf(article), queries.articles(Scope.Folder("Daily")))
        assertEquals(listOf("News"), queries.todaySections().keys.toList())

        val moved = initial.copy(subscriptions = listOf(source.copy(folders = listOf("Daily")), second))
        val updated = Queries(moved, now = now)
        assertEquals(1, updated.count(Scope.Folder("News")))
        assertEquals(listOf("Daily", "News"), updated.folders.keys.toList())
    }

    @Test fun backfillOnlyCountsAfterInteractionAndNeverInMainFeed() {
        val untouched = article.copy(isBackfill = true)
        val touched = untouched.copy(id = "2", savedAt = now)
        val queries = Queries(library(untouched, touched), now = now)
        assertEquals(0, queries.count(Scope.All))
        assertEquals(0, queries.count(Scope.Today))
        assertTrue(queries.articles(Scope.All).isEmpty())
        assertEquals(1, queries.count(Scope.Feed("a")))
        assertEquals(listOf(touched), queries.articles(Scope.Folder("Daily"), unreadOnly = true))
        assertEquals(listOf(untouched, touched), queries.articles(Scope.Feed("a"), oldestFirst = true))
    }

    @Test fun unreadWindowIsInclusiveAndRespectsExplicitUnreadAndFavoriteFeeds() {
        val boundary = article.copy(timestamp = now - 30 * day)
        val old = boundary.copy(id = "2", timestamp = boundary.timestamp - 1)
        val explicit = old.copy(id = "3", readAt = now)
        val rows = library(boundary, old, explicit)
        val queries = Queries(rows, now = now)
        assertEquals(listOf(boundary, explicit), queries.articles(Scope.All, unreadOnly = true))
        assertEquals(3, queries.articles(Scope.All).size)
        val pinned = Queries(rows.copy(favorites = listOf("feed:a")), now = now)
        assertEquals(3, pinned.count(Scope.All))
        assertFalse(pinned.isUnread(explicit.copy(isRead = true)))
    }

    @Test fun todayVariesSourcesAndExcludesReadOrExpiredRows() {
        val busy = (1..5).map { article.copy(id = it.toString(), timestamp = now - it) }
        val other = article.copy(id = "6", subscriptionId = "b", timestamp = now - day)
        val rows = library(*busy.toTypedArray(), other, article.copy(id = "7", isRead = true),
            article.copy(id = "8", timestamp = now - day - 1))
        val queries = Queries(rows, now = now)
        assertEquals(6, queries.count(Scope.Today))
        assertEquals(listOf("1", "6", "2", "3"), queries.todaySections().getValue("News").map { it.id })
        assertEquals(6, queries.articles(Scope.Today).size)
    }

    @Test fun shortsFilterChecksHostAndPathAndAllowsChannelException() {
        assertTrue(short.isShort)
        assertFalse(short.copy(link = "https://notyoutube.com/shorts/123").isShort)
        assertFalse(short.copy(link = "https://youtube.com/watch?v=/shorts/123").isShort)
        assertFalse(short.copy(link = "https://youtube.com/shorts/invalid url").isShort)
        assertTrue(source.copy(xmlUrl = "https://www.youtube.com/feeds/videos.xml").isYouTube)
        val rows = library(short)
        val hidden = Queries(rows, hideShorts = true, now = now)
        assertTrue(hidden.articles(Scope.Feed("a")).isEmpty())
        assertEquals(0, hidden.count(Scope.Folder("Daily")))
        assertEquals(1, Queries(rows, true, setOf("a"), now).count(Scope.All))
    }

    @Test fun readLaterIncludesUnfollowedAndHiddenItemsNewestSaveFirst() {
        val olderSave = short.copy(isSaved = true, savedAt = 1)
        val newerSave = olderSave.copy(id = "2", subscriptionId = "gone", isRead = true, savedAt = 2)
        val queries = Queries(library(olderSave, newerSave), hideShorts = true, now = now)
        assertTrue(queries.articles(Scope.All).isEmpty())
        assertEquals(listOf(newerSave, olderSave), queries.articles(Scope.ReadLater, unreadOnly = true))
    }

    @Test fun favoritesRetainOrderAndIgnoreDeletedScopes() {
        val rows = library(article).copy(
            subscriptions = listOf(source.copy(folders = listOf("News", "Read:Later"))),
            boards = listOf(Board("b", "Recipes")),
            favorites = listOf("board:b", "feed:gone", "folder:Read:Later", "feed:a", "board:gone"),
        )
        val queries = Queries(rows)
        assertEquals(listOf(Scope.Board("b"), Scope.Folder("Read:Later"), Scope.Feed("a")), queries.favorites)
        assertEquals("folder:Read:Later", queries.favorites[1].favoriteKey)
        assertEquals("Recipes", queries.title(Scope.Board("b")))
    }

    @Test fun collectionsIgnoreFeedFiltersAndUseReadOrder() {
        val first = short.copy(isRead = true, readAt = 1, note = "Look here")
        val second = short.copy(id = "2", subscriptionId = "gone", isRead = true, readAt = 2,
            timestamp = now - day, highlights = listOf("Tag"), boardIds = listOf("b"))
        val queries = Queries(library(first, second), hideShorts = true, now = now)
        assertEquals(listOf(second), queries.articles(Scope.Board("b"), unreadOnly = true))
        assertEquals(listOf(second, first), queries.articles(Scope.RecentlyRead))
        assertEquals(listOf(first, second), queries.articles(Scope.Annotated))
    }

    @Test fun searchSupportsBooleanTermsPhrasesAndSource() {
        val match = article.copy(title = "Green tea", link = "https://food.test/recipes", author = "Sam")
        val other = article.copy(id = "2", title = "Black tea", feedTitle = "Food", author = "Bob")
        val queries = Queries(library(match, other), now = now)
        assertEquals(listOf(match), queries.search("“green tea” OR coffee AND site:food NOT bob"))
        assertEquals(listOf(other), queries.search("+tea -sam site:FOOD"))
        assertEquals(listOf(match), queries.search("green site:test", titleOnly = true))
        assertTrue(queries.search("  AND site: ").isEmpty())
    }

    @Test fun searchCanNarrowByDatePlaceAndTitle() {
        val saved = article.copy(isSaved = true, note = "memo")
        val old = article.copy(id = "2", timestamp = now - day - 1, highlights = listOf("memo"))
        val queries = Queries(library(saved, old), now = now)
        assertEquals(listOf(saved, old), queries.search("memo", SearchPlace.Annotated))
        assertEquals(listOf(saved), queries.search("memo", days = 1))
        assertEquals(listOf(saved), queries.search("memo", SearchPlace.ReadLater))
        assertTrue(queries.search("memo", titleOnly = true).isEmpty())
        assertTrue(queries.search("memo", SearchPlace.Boards).isEmpty())
    }
}
