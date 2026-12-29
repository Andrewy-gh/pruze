package org.example.pruze

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import org.jsoup.Jsoup
import org.jsoup.nodes.TextNode
import java.util.UUID

@Composable
fun BoardTools(board: Board?, act: (Action) -> Unit, dismiss: () -> Unit) {
    var title by rememberSaveable { mutableStateOf(board?.title.orEmpty()) }
    var deleting by rememberSaveable { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text(when {
            deleting -> "Delete “${board?.title}”?"
            board == null -> "New board"
            else -> "Edit board"
        }) },
        text = {
            if (deleting) Text("This removes the board from all devices. Your articles and notes remain.")
            else Column {
                OutlinedTextField(title, { title = it }, singleLine = true, label = { Text("Name") })
                if (board != null) TextButton({ deleting = true }) {
                    Text("Delete board", color = MaterialTheme.colorScheme.error)
                }
            }
        },
        confirmButton = {
            TextButton({
                if (deleting) act(Action("boardDeleted", boardId = requireNotNull(board).id))
                else act(Action("board", boardId = board?.id ?: UUID.randomUUID().toString(), title = title.trim()))
                dismiss()
            }, enabled = deleting || title.isNotBlank()) { Text(if (deleting) "Delete" else "Save") }
        },
        dismissButton = { TextButton(dismiss) { Text("Cancel") } },
    )
}

@Composable
fun ArticleTools(article: Article, library: Library, act: (Action) -> Unit, dismiss: () -> Unit) {
    var note by rememberSaveable { mutableStateOf(article.note) }
    var highlights by rememberSaveable { mutableStateOf(article.highlights) }
    var phrase by rememberSaveable { mutableStateOf("") }
    var boards by rememberSaveable { mutableStateOf(article.boardIds) }
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text("Notes and boards") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(note, { note = it }, label = { Text("Note") }, minLines = 3)
                Text("Highlights", style = MaterialTheme.typography.titleSmall)
                highlights.forEach { text ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(text, Modifier.weight(1f))
                        TextButton({ highlights = highlights - text }) { Text("Remove") }
                    }
                }
                OutlinedTextField(phrase, { phrase = it }, label = { Text("Paste a phrase to highlight") })
                TextButton({
                    highlights = (highlights + phrase.trim()).distinct()
                    phrase = ""
                }, enabled = phrase.isNotBlank()) { Text("Add highlight") }
                if (library.boards.isNotEmpty()) Text("Boards", style = MaterialTheme.typography.titleSmall)
                library.boards.forEach { board ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(board.id in boards, { add ->
                            boards = if (add) boards + board.id else boards - board.id
                        })
                        Text(board.title)
                    }
                }
            }
        },
        confirmButton = {
            TextButton({
                if (note != article.note) act(Action("note", article.id, text = note))
                val phrases = if (phrase.isBlank()) highlights else (highlights + phrase.trim()).distinct()
                if (phrases != article.highlights) act(Action("highlights", article.id, phrases = phrases))
                library.boards.forEach { board ->
                    val add = board.id in boards
                    if (add != (board.id in article.boardIds)) {
                        act(Action("boardItem", article.id, add, boardId = board.id))
                    }
                }
                dismiss()
            }) { Text("Save") }
        },
        dismissButton = { TextButton(dismiss) { Text("Cancel") } },
    )
}

// Only edit text nodes. A phrase from another device must never become HTML.
fun highlightHtml(cleaned: String, highlights: List<String>): String {
    val phrases = highlights.filter { it.isNotBlank() }.distinct().sortedByDescending { it.length }
    if (phrases.isEmpty()) return cleaned
    val body = Jsoup.parseBodyFragment(cleaned).body()
    val matcher = Regex(phrases.joinToString("|") { Regex.escape(it) }, RegexOption.IGNORE_CASE)
    for (node in body.allElements.flatMap { it.textNodes() }) {
        val text = node.wholeText
        var start = 0
        for (match in matcher.findAll(text)) {
            node.before(TextNode(text.substring(start, match.range.first)))
            node.before(org.jsoup.nodes.Element("mark").text(match.value))
            start = match.range.last + 1
        }
        if (start > 0) node.text(text.substring(start))
    }
    return body.html()
}
