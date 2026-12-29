package org.example.pruze

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

class ServerTest {
    @Test(timeout = 20000)
    fun crossDeviceSync() {
        assumeTrue("Build the Node server and set PRUZE_CONTRACT=1", System.getenv("PRUZE_CONTRACT") == "1")
        val child = ProcessBuilder("node", "src/test/server.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT).start()
        try {
            val url = requireNotNull(child.inputStream.bufferedReader().readLine())
            assertThrows(FeedFailure::class.java) { FeedClient(url, "bad").sync(null) }
            val phone = FeedClient(url, "test-only")
            val other = FeedClient(url, "test-only")
            val initial = phone.sync(null)
            assertTrue(initial.reset)
            assertEquals(listOf("Tech", "Projects"), initial.subscriptions.single().folders)
            val article = initial.articles.single()
            assertTrue(phone.content(article).contains("Body text"))
            val offline = listOf(Action("saved", article.id, true))
            other.send(listOf(Action("read", article.id, true)))
            assertEquals(0, phone.sendPending(initial, offline))
            val changes = phone.sync(initial)
            assertFalse(changes.reset)
            assertTrue(changes.articles.single().run { isRead && isSaved })
            // An interrupted response may cause exactly the same action to be sent again.
            assertEquals(0, phone.sendPending(initial, offline))
            // Equal action times can advance the revision but must not duplicate history.
            val replay = other.sync(changes)
            assertEquals(changes.articles, replay.articles)
            assertTrue(other.sync(replay).articles.isEmpty())
            val history = wire.parseToJsonElement(phone.request("GET", "/api/reading-history"))
            assertEquals(2, history.jsonObject.getValue("history").jsonArray.size)

            val edits = listOf(
                Action("favorites", phrases = listOf("folder:Tech")),
                Action("board", boardId = "ideas", title = "Ideas"),
                Action("boardItem", article.id, true, boardId = "ideas"),
                Action("highlights", article.id, phrases = listOf("Body")),
                Action("note", article.id, text = "Remember this"),
            )
            assertEquals(0, phone.send(edits))
            val organized = other.sync(changes)
            assertEquals(listOf("folder:Tech"), organized.favorites)
            assertEquals(listOf(Board("ideas", "Ideas")), organized.boards)
            with(organized.articles.single()) {
                assertEquals(listOf("ideas"), boardIds)
                assertEquals(listOf("Body"), highlights)
                assertEquals("Remember this", note)
            }
            phone.request("PATCH", "/api/subscriptions/sub_1",
                """{"title":"Renamed","folders":["Projects","Tech"]}""")
            val feed = other.sync(organized).subscriptions.single()
            assertEquals("Renamed", feed.title)
            assertEquals(listOf("Projects", "Tech"), feed.folders)
            assertTrue(phone.request("GET", "/api/opml").contains("Renamed"))
        } finally {
            child.destroy()
        }
    }
}
