package org.example.pruze

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

internal data class SearchFilter(
    val query: String = "",
    val place: SearchPlace = SearchPlace.Everywhere,
    val days: Int? = null,
    val titleOnly: Boolean = false
) : java.io.Serializable

@Composable
internal fun SearchBar(filter: SearchFilter, change: (SearchFilter) -> Unit) {
    Column(Modifier.padding(horizontal = 16.dp)) {
        OutlinedTextField(filter.query, { change(filter.copy(query = it)) },
            Modifier.fillMaxWidth(), singleLine = true, label = { Text("Search downloaded articles") },
            placeholder = { Text("Try a phrase or site:example.org") })
        Row(Modifier.horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
            Choice("In", filter.place, SearchPlace.entries) { change(filter.copy(place = it)) }
            Choice("Date", filter.days?.let { if (it == 1) "1 day" else "$it days" } ?: "Any time",
                listOf("Any time", "1 day", "7 days", "30 days", "90 days")) {
                change(filter.copy(days = it.substringBefore(' ').toIntOrNull()))
            }
            Checkbox(filter.titleOnly, { change(filter.copy(titleOnly = it)) })
            Text("Title only")
        }
    }
}
