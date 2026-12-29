package org.example.pruze

import java.net.URI

internal val Article.isAnnotated: Boolean get() = note.isNotEmpty() || highlights.isNotEmpty()

enum class SearchPlace {
    Everywhere, Boards, ReadLater, Annotated, RecentlyRead;

    internal fun includes(article: Article): Boolean = when (this) {
        Everywhere -> true
        Boards -> article.boardIds.isNotEmpty()
        ReadLater -> article.isSaved
        Annotated -> article.isAnnotated
        RecentlyRead -> article.isRead
    }
}

/** Every group must match. OR adds an alternative to the previous group, as in FeedCore. */
internal class SearchTerms(query: String, private val titleOnly: Boolean) {
    private data class Term(val text: String, val site: Boolean, val excluded: Boolean)

    private val groups = mutableListOf<MutableList<Term>>()
    val isEmpty: Boolean get() = groups.isEmpty()

    init {
        val text = query.replace('“', '"').replace('”', '"')
        var join = false
        var exclude = false
        var i = 0
        while (i < text.length) {
            if (text[i].isWhitespace()) {
                i++
                continue
            }
            val negative = text[i] == '-'
            if (negative || text[i] == '+') i++
            val quoted = text.getOrNull(i) == '"'
            if (quoted) i++
            val start = i
            while (i < text.length && (if (quoted) text[i] != '"' else !text[i].isWhitespace())) i++
            val token = text.substring(start, i)
            if (quoted && i < text.length) i++
            if (!quoted) {
                when (token) {
                    "AND" -> continue
                    "OR" -> {
                        join = groups.isNotEmpty()
                        continue
                    }
                    "NOT" -> {
                        exclude = true
                        continue
                    }
                }
            }
            val site = !quoted && token.startsWith("site:", ignoreCase = true)
            val term = Term(if (site) token.drop(5) else token, site, exclude || negative)
            exclude = false
            if (term.text.isEmpty()) continue
            if (join) groups.last().add(term) else groups.add(mutableListOf(term))
            join = false
        }
    }

    fun matches(article: Article): Boolean = groups.all { alternatives ->
        alternatives.any { it.excluded != article.contains(it) }
    }

    private fun Article.contains(term: Term): Boolean {
        fun String.matchesTerm() = contains(term.text, ignoreCase = true)
        if (term.site) {
            return feedTitle.matchesTerm() ||
                runCatching { URI(link).host?.matchesTerm() == true }.getOrDefault(false)
        }
        return title.matchesTerm() || (!titleOnly && (
            feedTitle.matchesTerm() || summary.matchesTerm() || author.matchesTerm() ||
                note.matchesTerm() || highlights.any { it.matchesTerm() }
            ))
    }
}
