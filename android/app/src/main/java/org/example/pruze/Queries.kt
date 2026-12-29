package org.example.pruze

import java.io.Serializable
import java.net.URI

sealed interface Scope : Serializable {
    data object Today : Scope
    data object All : Scope
    data object ReadLater : Scope
    data object RecentlyRead : Scope
    data object Annotated : Scope
    data class Board(val id: String) : Scope
    data class Feed(val id: String) : Scope
    data class Folder(val title: String) : Scope

    val isCollection: Boolean get() = when (this) {
        ReadLater, RecentlyRead, Annotated, is Board -> true
        else -> false
    }

    val favoriteKey: String? get() = when (this) {
        is Folder -> "folder:$title"
        is Feed -> "feed:$id"
        is Board -> "board:$id"
        else -> null
    }
}

private const val DAY = 86_400_000L

private fun youtubeUrl(value: String): URI? {
    val uri = runCatching { URI(value) }.getOrNull() ?: return null
    if (uri.scheme?.lowercase() !in listOf("https", "http")) return null
    val host = uri.host?.lowercase() ?: return null
    return uri.takeIf { host == "youtube.com" || host.endsWith(".youtube.com") }
}

val Subscription.isYouTube: Boolean get() = youtubeUrl(xmlUrl) != null
val Article.isShort: Boolean
    get() = "/shorts/" in link && youtubeUrl(link)?.rawPath?.startsWith("/shorts/") == true

/** A snapshot of the library and the device's filters. Time is in epoch milliseconds. */
class Queries(
    private val library: Library,
    private val hideShorts: Boolean = false,
    private val showShortsFor: Set<String> = emptySet(),
    private val now: Long = System.currentTimeMillis(),
) {
    private val subscriptions = library.subscriptions.associateBy { it.id }
    private val favoriteKeys = library.favorites.toSet()
    private val membership = subscriptions.mapValues { (_, feed) ->
        feed.folders.filter { it.isNotBlank() }.distinct()
            .ifEmpty { listOf(feed.folder.ifBlank { "Uncategorized" }) }
    }
    val folders: Map<String, List<Subscription>> = buildMap<String, MutableList<Subscription>> {
        for ((id, feed) in subscriptions) {
            for (folder in membership.getValue(id)) getOrPut(folder) { mutableListOf() }.add(feed)
        }
    }

    val favorites: List<Scope> by lazy {
        favoriteKeys.mapNotNull { key ->
            val id = key.substringAfter(':', "")
            when (key.substringBefore(':')) {
                "feed" -> Scope.Feed(id).takeIf { id in subscriptions }
                "folder" -> Scope.Folder(id).takeIf { id in folders }
                "board" -> Scope.Board(id).takeIf { library.boards.any { board -> board.id == id } }
                else -> null
            }
        }
    }

    fun search(
        query: String,
        place: SearchPlace = SearchPlace.Everywhere,
        days: Int? = null,
        titleOnly: Boolean = false,
    ): List<Article> {
        val terms = SearchTerms(query, titleOnly)
        if (terms.isEmpty) return emptyList()
        val earliest = days?.let { now - it * DAY } ?: 0L
        return library.articles.filter { article ->
            article.timestamp >= earliest && place.includes(article) && terms.matches(article)
        }.sortedWith(compareByDescending<Article> { it.timestamp }.thenByDescending { it.id }).take(200)
    }

    fun title(scope: Scope): String = when (scope) {
        Scope.Today -> "Today"
        Scope.All -> "All Articles"
        Scope.ReadLater -> "Read Later"
        Scope.Annotated -> "Annotated"
        Scope.RecentlyRead -> "Recently Read"
        is Scope.Board -> library.boards.find { it.id == scope.id }?.title ?: "Board"
        is Scope.Folder -> scope.title
        is Scope.Feed -> subscriptions[scope.id]?.title ?: "Feed"
    }

    // Ageing out never modifies reading state. Explicitly returning to unread overrides age.
    fun isUnread(article: Article): Boolean = with(article) {
        !isRead && (!isBackfill || readAt > 0 || savedAt > 0) &&
            (timestamp >= now - 30 * DAY || readAt > 0 || "feed:$subscriptionId" in favoriteKeys)
    }

    private fun visible(article: Article) = article.subscriptionId in subscriptions &&
        !(hideShorts && article.subscriptionId !in showShortsFor && article.isShort)

    private val counts by lazy {
        val result = mutableMapOf<Scope, Int>()
        fun increment(scope: Scope) { result[scope] = result.getOrDefault(scope, 0) + 1 }
        for (article in library.articles) {
            if (!isUnread(article) || !visible(article)) continue
            increment(Scope.Feed(article.subscriptionId))
            for (folder in membership.getValue(article.subscriptionId)) increment(Scope.Folder(folder))
            if (article.isBackfill) continue
            increment(Scope.All)
            if (article.timestamp >= now - DAY) increment(Scope.Today)
        }
        result
    }

    fun count(scope: Scope): Int = counts[scope] ?: 0

    fun articles(
        scope: Scope,
        unreadOnly: Boolean = false,
        oldestFirst: Boolean = false,
    ): List<Article> {
        if (scope == Scope.Today) return todayGroups.values.flatten()
        val order = compareBy<Article> { it.timestamp }.thenBy { it.id }
        val sort = when (scope) {
            Scope.ReadLater -> compareByDescending<Article> { it.savedAt }.thenByDescending { it.id }
            Scope.RecentlyRead -> compareByDescending<Article> { it.readAt }.thenByDescending { it.id }
            else -> if (oldestFirst) order else order.reversed()
        }
        return library.articles.filter { article ->
            // Personal collections survive unfollowing and intentionally ignore feed filters.
            if (!scope.isCollection && (!visible(article) || (unreadOnly && !isUnread(article)))) {
                return@filter false
            }
            when (scope) {
                Scope.ReadLater -> article.isSaved
                Scope.RecentlyRead -> article.isRead
                Scope.Annotated -> article.isAnnotated
                is Scope.Board -> scope.id in article.boardIds
                is Scope.Feed -> article.subscriptionId == scope.id
                is Scope.Folder -> scope.title in membership.getValue(article.subscriptionId)
                Scope.All, Scope.Today -> !article.isBackfill
            }
        }.sortedWith(sort)
    }

    // Group by the primary folder so that multi-folder subscriptions do not repeat in Today.
    private val todayGroups by lazy {
        val byFolder = articles(Scope.All, unreadOnly = true)
            .takeWhile { it.timestamp >= now - DAY }
            .groupBy { membership.getValue(it.subscriptionId).first() }
        buildMap {
            for (folder in folders.keys) {
                val articles = byFolder[folder] ?: continue
                // Stable sort preserves recency within each round of one article per source.
                val rounds = mutableMapOf<String, Int>()
                val ranked = articles.map { article ->
                    val round = rounds.getOrDefault(article.subscriptionId, 0)
                    rounds[article.subscriptionId] = round + 1
                    round to article
                }
                put(folder, ranked.sortedBy { it.first }.map { it.second })
            }
        }
    }

    fun todaySections(): Map<String, List<Article>> = todayGroups.mapValues { it.value.take(4) }
}
