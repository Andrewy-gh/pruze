package org.example.pruze

import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.MockResponse
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class DataTest {
    private val row = Article(id = "one", subscriptionId = "news", feedTitle = "Old")
    private val changes = Changes(
        epoch = "same", cursor = 54, reset = false, refreshing = false, lastRefreshAt = 13,
        subscriptions = listOf(Subscription("news", "New", "Tech", listOf("Tech", "News"))),
        boards = emptyList(), favorites = emptyList(), articles = emptyList(),
    )

    @Test fun pinnedUnreadSurvivesFullCache() {
        val old = row.copy(id = "pinned", timestamp = 1)
        val newer = (2L..5002L).map { row.copy(id = it.toString(), isRead = true, timestamp = it) }
        val result = changes.copy(favorites = listOf("feed:news"))
            .merge(newer + old, emptyList(), 40L * 86_400_000)
        assertTrue(result.any { it.id == "pinned" })
    }

    @Test fun offlineProjectionSurvivesIncrementalPullWithoutChangingServerCopy() {
        val edits = listOf(Action("read", "one", true, at = 10), Action("note", "one", text = "later"))
        val delta = changes.copy(articles = listOf(row.copy(isSaved = true)))
        val saved = Library(articles = delta.merge(listOf(row), edits, 0))
        val projected = saved.overlay(edits).articles.single()
        assertTrue(projected.isRead)
        assertEquals(10L, projected.readAt)
        assertEquals("later", projected.note)
        assertTrue(projected.isSaved)
        assertEquals("New", projected.feedTitle)
        assertFalse(saved.articles.single().isRead)
        assertEquals("", saved.articles.single().note)
    }

    @Test fun resetRemovesStaleRowsButPreservesAnInFlightSave() {
        val before = listOf(row, row.copy(id = "two"))
        val edits = listOf(Action("saved", "one", true))
        val rows = changes.copy(reset = true).merge(before, edits, 0)
        assertEquals(listOf("one"), rows.map { it.id })
        assertTrue(Library(articles = rows).overlay(edits).articles.single().isSaved)
    }

    @Test fun actionReplayIsOrderedAndIdempotent() {
        val edits = listOf(
            Action("read", "one", true), Action("readCleared", "one"),
            Action("board", boardId = "x", title = "Trip"),
            Action("boardItem", "one", true, boardId = "x"),
            Action("highlights", "one", phrases = listOf("quote")),
            Action("favorites", phrases = listOf("board:x")),
        )
        val library = Library(articles = listOf(row)).overlay(edits)
        assertEquals(library, library.overlay(edits))
        assertEquals(listOf("x"), library.articles.single().boardIds)
        assertEquals(listOf("quote"), library.articles.single().highlights)
        assertEquals(0L, library.articles.single().readAt)
        assertEquals(listOf("board:x"), library.favorites)
        val deleted = library.overlay(listOf(Action("boardDeleted", boardId = "x")))
        assertTrue(deleted.boards.isEmpty())
        assertTrue(deleted.articles.single().boardIds.isEmpty())
    }

    @Test fun onlyExplicitLocalHttpIsAllowed() {
        assertEquals("https://feeds.example", serverAddress("feeds.example/"))
        assertEquals("http://10.0.2.2:4173", serverAddress("http://10.0.2.2:4173"))
        listOf("http://example.com", "http://192.168.1.1.example.com", "https://user:secret@example.com",
            "https://example.com/?token=secret").forEach {
            assertThrows(FeedFailure::class.java) { serverAddress(it) }
        }
    }

    @Test fun editQueuedDuringPullCannotFollowTheResponseIntoAnotherLibrary() {
        val queue = mutableListOf<Edit>()
        val through = queue.lastOrNull()?.sequence ?: 0L
        // act() takes the storage lock while sync() is waiting for the GET response.
        val edit = Edit(wire.encodeToString(Action("saved", "one", true)), sequence = 1)
        queue.add(edit)
        val replacement = changes.copy(epoch = "replacement", reset = true)
        assertThrows(FeedFailure::class.java) {
            replacement.pendingAfterPull(changes, queue, through)
        }
        assertEquals(listOf(edit), queue)
        assertEquals(listOf(edit), changes.copy(reset = true).pendingAfterPull(changes, queue, through))
        assertTrue(replacement.pendingAfterPull(changes, emptyList(), through).isEmpty())
    }

    @Test fun replacementDatabaseNeverReceivesQueuedEdits() {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody(wire.encodeToString(changes.copy(epoch = "replacement"))))
            server.enqueue(MockResponse().setBody("""{"applied":1,"rejected":0}"""))
            val client = FeedClient(server.url("/").toString().trimEnd('/'), "test")
            assertThrows(FeedFailure::class.java) {
                client.sendPending(changes, listOf(Action("note", "one", text = "private")))
            }
            assertEquals(1, server.requestCount)
            assertEquals("GET", server.takeRequest().method)
        }
    }

    @Test fun requestsRoundTripWithAuthenticationCursorAndExplicitFalseValues() {
        MockWebServer().use { server ->
            server.start()
            val url = server.url("/").toString().trimEnd('/')
            server.enqueue(MockResponse().setBody(wire.encodeToString(changes)))
            server.enqueue(MockResponse().setBody("""{"applied":1,"rejected":1,"rejectedIds":["bad"]}"""))
            server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "$url/api/sync"))
            server.enqueue(MockResponse().setResponseCode(401))
            val client = FeedClient(url, "local-test")
            assertEquals(changes, client.sync(changes))
            val request = server.takeRequest()
            assertEquals("/api/sync?epoch=same&cursor=54", request.path)
            assertEquals("Bearer local-test", request.getHeader("Authorization"))
            assertEquals(0L, request.bodySize)
            val edit = Action("saved", "one", false)
            assertEquals(1, client.send(listOf(edit, Action("invalid", id = "bad"))))
            val first = wire.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject["actions"]!!.jsonArray[0].jsonObject
            assertEquals("false", first["value"]!!.jsonPrimitive.content)
            assertEquals(edit.id, first["id"]!!.jsonPrimitive.content)
            assertThrows(FeedFailure::class.java) { client.request("GET", "/api/redirect") }
            assertEquals(3, server.requestCount)
        }
    }
}
