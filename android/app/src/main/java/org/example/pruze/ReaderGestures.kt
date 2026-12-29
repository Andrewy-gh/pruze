package org.example.pruze

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

@Composable
internal fun MarkOnScroll(list: LazyListState, rows: List<Article>, repo: Repository) {
    val latest by rememberUpdatedState(rows)
    LaunchedEffect(list) {
        // Only mark rows that were actually visible and crossed the upper edge in a
        // user scroll. Never infer reading from a restored position or a list reorder.
        var previous = emptyList<Pair<Int, Any>>()
        snapshotFlow {
            list.isScrollInProgress to list.layoutInfo.visibleItemsInfo.map { it.index to it.key }
        }.collect { (moving, visible) ->
            val first = visible.firstOrNull()?.first
            if (moving && first != null) {
                val changes = previous.mapNotNull { (index, key) ->
                    val row = latest.getOrNull(index)
                    if (index < first && row != null && row.id == key && !row.isRead && !row.isBackfill)
                        Action("read", row.id, true) else null
                }
                if (changes.isNotEmpty()) repo.act(changes)
            }
            previous = visible
        }
    }
}

@Composable
internal fun SwipeRow(
    settings: ReaderSettings, article: Article, perform: (Gesture) -> Unit, content: @Composable () -> Unit,
) {
    val latest by rememberUpdatedState(perform)
    val state = rememberSwipeToDismissBoxState(confirmValueChange = { direction ->
        when (direction) {
            SwipeToDismissBoxValue.StartToEnd -> latest(settings.right)
            SwipeToDismissBoxValue.EndToStart -> latest(settings.left)
            SwipeToDismissBoxValue.Settled -> Unit
        }
        false
    })
    SwipeToDismissBox(
        state,
        enableDismissFromStartToEnd = settings.right != Gesture.Disabled,
        enableDismissFromEndToStart = settings.left != Gesture.Disabled,
        backgroundContent = {
            val right = state.dismissDirection == SwipeToDismissBoxValue.StartToEnd
            val action = if (right) settings.right else settings.left
            val label = when (action) {
                Gesture.Read -> if (article.isRead) "Unread" else "Read"
                Gesture.Save -> if (article.isSaved) "Unsave" else "Save"
                else -> action.name
            }
            Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.primaryContainer)
                .padding(horizontal = 16.dp), contentAlignment = if (right) Alignment.CenterStart else Alignment.CenterEnd) {
                Text(label, color = MaterialTheme.colorScheme.onPrimaryContainer)
            }
        }
    ) { Surface { content() } }
}
