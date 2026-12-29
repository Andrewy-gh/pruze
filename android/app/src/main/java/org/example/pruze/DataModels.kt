package org.example.pruze

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.util.UUID

internal val wire = Json {
    ignoreUnknownKeys = true
    // False, empty text and empty lists are meaningful actions on the wire.
    encodeDefaults = true
}

@Serializable
data class Article(
    val id: String = "",
    val subscriptionId: String = "",
    val feedTitle: String = "",
    val title: String = "",
    val link: String = "",
    val summary: String = "",
    val author: String = "",
    val image: String = "",
    val contentVersion: String = "",
    val timestamp: Long = 0,
    val isBackfill: Boolean = false,
    val isRead: Boolean = false,
    val isSaved: Boolean = false,
    val readAt: Long = 0,
    val savedAt: Long = 0,
    val note: String = "",
    val highlights: List<String> = emptyList(),
    val boardIds: List<String> = emptyList(),
)

@Serializable
data class Subscription(
    val id: String = "",
    val title: String = "",
    val folder: String = "",
    val folders: List<String> = listOf(folder),
    val xmlUrl: String = "",
    val htmlUrl: String = "",
    val error: String = "",
    val updatedAt: Long = 0,
)

@Serializable
data class Board(val id: String = "", val title: String = "")

@Serializable
data class Action(
    val kind: String,
    val articleId: String = "",
    val value: Boolean = false,
    val text: String = "",
    val phrases: List<String> = emptyList(),
    val boardId: String = "",
    val title: String = "",
    val id: String = UUID.randomUUID().toString(),
    val at: Long = System.currentTimeMillis(),
)

data class Library(
    val articles: List<Article> = emptyList(),
    val subscriptions: List<Subscription> = emptyList(),
    val boards: List<Board> = emptyList(),
    val favorites: List<String> = emptyList(),
    val connected: Boolean = false,
    val busy: Boolean = false,
    val error: String = "",
    val pending: Int = 0,
    val server: String = "",
    val loaded: Boolean = false,
    val refreshing: Boolean = false,
    val retryRefresh: Boolean = false,
    val lastRefreshAt: Long = 0,
)

@Serializable
internal data class Changes(
    val epoch: String,
    val cursor: Long,
    val reset: Boolean,
    val refreshing: Boolean,
    val lastRefreshAt: Long,
    val subscriptions: List<Subscription>,
    val boards: List<Board>,
    val favorites: List<String>,
    val articles: List<Article>,
)

// The persisted copy is always server state. Local edits are projected on top
// until acknowledged, so a rejected action never needs an inverse operation.
internal fun Library.overlay(edits: List<Action>): Library {
    if (edits.isEmpty()) return this
    val rows = articles.associateByTo(linkedMapOf()) { it.id }
    var pins = favorites
    var groups = boards
    for (edit in edits) {
        when (edit.kind) {
            "favorites" -> pins = edit.phrases
            "board" -> groups = (groups.filterNot { it.id == edit.boardId } +
                Board(edit.boardId, edit.title)).sortedBy { it.title.lowercase() }
            "boardDeleted" -> {
                groups = groups.filterNot { it.id == edit.boardId }
                rows.replaceAll { _, row ->
                    if (edit.boardId in row.boardIds) row.copy(boardIds = row.boardIds - edit.boardId)
                    else row
                }
            }
            else -> {
                val row = rows[edit.articleId] ?: continue
                rows[row.id] = when (edit.kind) {
                    "read" -> row.copy(isRead = edit.value, readAt = edit.at)
                    "readCleared" -> row.copy(isRead = false, readAt = 0)
                    "saved" -> row.copy(isSaved = edit.value, savedAt = edit.at)
                    "note" -> row.copy(note = edit.text)
                    "highlights" -> row.copy(highlights = edit.phrases)
                    "boardItem" -> row.copy(boardIds = (row.boardIds - edit.boardId) +
                        if (edit.value) listOf(edit.boardId) else emptyList())
                    else -> row
                }
            }
        }
    }
    return copy(articles = rows.values.toList(), favorites = pins, boards = groups)
}

internal fun Changes.merge(previous: List<Article>, pending: List<Action>, now: Long): List<Article> {
    val titles = subscriptions.associate { it.id to it.title }
    val rows = if (reset) mutableMapOf() else previous.associateByTo(mutableMapOf()) { it.id }
    val editing = pending.mapTo(hashSetOf()) { it.articleId }
    // An in-flight save can refer to an older article outside the reset window.
    if (reset) previous.filter { it.id in editing }.forEach { rows[it.id] = it }
    articles.forEach { rows[it.id] = it }
    val cutoff = now - 30L * 86_400_000
    val kept = mutableListOf<Article>()
    val ordinary = mutableListOf<Article>()
    val waiting = mutableListOf<Article>()
    for (row in rows.values) {
        val title = titles[row.subscriptionId]
        val item = if (title == null || title == row.feedTitle) row else row.copy(feedTitle = title)
        when {
            row.id in editing || row.isSaved || row.note.isNotEmpty() ||
                row.highlights.isNotEmpty() || row.boardIds.isNotEmpty() -> kept.add(item)
            title == null -> continue
            !row.isRead && (!row.isBackfill || row.readAt > 0 || row.savedAt > 0) &&
                (row.timestamp >= cutoff || row.readAt > 0 || "feed:${row.subscriptionId}" in favorites) -> waiting.add(item)
            else -> ordinary.add(item)
        }
    }
    ordinary.sortByDescending { it.timestamp }
    return (kept + waiting + ordinary.take((5000 - waiting.size).coerceAtLeast(0)))
        .sortedByDescending { it.timestamp }
}
