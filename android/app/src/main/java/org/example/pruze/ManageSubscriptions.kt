@file:OptIn(ExperimentalMaterial3Api::class)

package org.example.pruze

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*

@Composable
fun ManageSubscriptions(repo: Repository, library: Library, back: () -> Unit) {
    val scope = rememberCoroutineScope()
    val resolver = LocalContext.current.contentResolver
    val folders = remember(library.subscriptions) {
        library.subscriptions.flatMap { it.folders }.distinct().sortedBy { it.lowercase() }
    }
    var address by rememberSaveable { mutableStateOf("") }
    var filter by rememberSaveable { mutableStateOf("") }
    var matches by remember { mutableStateOf(emptyList<Subscription>()) }
    var feed by remember { mutableStateOf<Subscription?>(null) }
    var folder by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf("") }
    var confirm by remember { mutableStateOf<String?>(null) }
    var importing by remember { mutableStateOf(false) }

    fun runRequest(work: suspend () -> String) {
        if (busy) return
        busy = true
        message = ""
        scope.launch {
            try {
                message = work()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                message = (error as? FeedFailure)?.message ?: "Couldn’t complete the request. Check the file and server connection."
            } finally {
                busy = false
            }
        }
    }

    fun update(method: String, path: String, body: JsonObject = buildJsonObject {}) {
        runRequest {
            repo.request(method, path, body.toString())
            feed = null
            folder = null
            address = ""
            matches = emptyList()
            repo.sync()
            repo.state.value.error.ifEmpty { "Subscriptions updated" }
        }
    }

    val exportFile = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("text/xml")) { uri ->
        if (uri != null) runRequest {
            val xml = repo.request("GET", "/api/opml")
            withContext(Dispatchers.IO) {
                checkNotNull(resolver.openOutputStream(uri)).bufferedWriter().use { it.write(xml) }
            }
            "Exported subscriptions"
        }
    }
    val importFile = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) runRequest {
            val text = withContext(Dispatchers.IO) {
                checkNotNull(resolver.openInputStream(uri)).bufferedReader().use { reader ->
                    val buffer = CharArray(8192)
                    buildString {
                        while (true) {
                            val count = reader.read(buffer)
                            if (count < 0) break
                            if (length + count > 10_000_000) throw FeedFailure("This file exceeds the import limit.")
                            append(buffer, 0, count)
                        }
                    }
                }
            }
            val result = repo.request("POST", "/api/opml", buildJsonObject { put("opml", text) }.toString())
            val added = wire.parseToJsonElement(result).jsonObject.getValue("added").jsonPrimitive.int
            repo.sync()
            repo.state.value.error.ifEmpty { "Imported $added new subscriptions" }
        }
    }

    val editing = feed != null || folder != null
    fun leave() {
        if (editing) {
            feed = null
            folder = null
            message = ""
        } else back()
    }
    BackHandler { if (!busy) leave() }
    Column(Modifier.fillMaxSize().imePadding()) {
        TopAppBar(
            title = { Text(when {
                folder != null -> "Edit folder"
                feed?.id == "" -> "Follow feed"
                feed != null -> "Edit feed"
                else -> "Subscriptions"
            }) },
            navigationIcon = {
                IconButton({ leave() }, enabled = !busy) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back")
                }
            }
        )
        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (message.isNotBlank()) Text(message, Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
        val source = feed
        val group = folder
        val padding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 64.dp, top = 8.dp)
        if (source != null) {
            var title by remember(source) { mutableStateOf(source.title) }
            var names by remember(source) { mutableStateOf(source.folders.joinToString("\n")) }
            val selected = names.lines().map { it.trim() }.filter { it.isNotEmpty() }.distinct()
            val following = source.id.isEmpty()
            LazyColumn(contentPadding = padding, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                item {
                    Text(source.xmlUrl)
                    OutlinedTextField(title, { title = it }, Modifier.fillMaxWidth(),
                        label = { Text("Feed name") }, singleLine = true)
                }
                item {
                    OutlinedTextField(names, { names = it }, Modifier.fillMaxWidth(),
                        label = { Text("Folders") }, supportingText = { Text("One folder per line, primary first") })
                }
                item {
                    Button({
                        val body = buildJsonObject {
                            put("title", title.trim())
                            put("folders", JsonArray(selected.map { JsonPrimitive(it) }))
                            if (following) {
                                put("xmlUrl", source.xmlUrl)
                                put("htmlUrl", source.htmlUrl)
                            }
                        }
                        if (following) update("POST", "/api/subscriptions", body)
                        else update("PATCH", "/api/subscriptions/${source.id}", body)
                    }, enabled = !busy && title.isNotBlank() && selected.isNotEmpty()) {
                        Text(if (following) "Follow" else "Save")
                    }
                    if (!following) TextButton({ confirm = "Unfollow ${source.title} in every folder?" }, enabled = !busy) {
                        Text("Unfollow", color = MaterialTheme.colorScheme.error)
                    }
                }
                items(folders) { name ->
                    FilterChip(name in selected, {
                        names = (if (name in selected) selected - name else selected + name).joinToString("\n")
                    }, label = { Text(name) })
                }
            }
        } else if (group != null) {
            var name by remember(group) { mutableStateOf(group) }
            fun rename() = update("POST", "/api/folders/rename", buildJsonObject {
                put("from", group)
                put("to", name.trim())
            })
            LazyColumn(contentPadding = padding) {
                item {
                    OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth(),
                        label = { Text("Folder name") }, singleLine = true)
                    val merging = name.trim() in folders && name.trim() != group
                    if (merging) Text("These two folders will merge.")
                    Button({ rename() }, enabled = !busy && name.isNotBlank() && name.trim() != group) {
                        Text(if (merging) "Merge folders" else "Rename")
                    }
                    TextButton({
                        confirm = "Delete $group? Feeds with no other folder will be unfollowed."
                    }, enabled = !busy) {
                        Text("Delete folder", color = MaterialTheme.colorScheme.error)
                    }
                }
            }
        } else {
            LazyColumn(contentPadding = padding, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                item {
                    OutlinedTextField(address, { address = it; matches = emptyList() }, Modifier.fillMaxWidth(),
                        label = { Text("Website, feed address or r/name") }, singleLine = true, enabled = !busy)
                    Button({
                        runRequest {
                            val result = repo.request("GET", "/api/discover?url=" + Uri.encode(address.trim()))
                            val list = wire.parseToJsonElement(result).jsonObject.getValue("feeds")
                            matches = wire.decodeFromJsonElement<List<Subscription>>(list)
                            if (matches.isEmpty()) "No feeds found" else "Select a feed"
                        }
                    }, enabled = !busy && address.isNotBlank()) { Text("Find feeds") }
                }
                items(matches) { match ->
                    ListItem(headlineContent = { Text(match.title) }, supportingContent = { Text(match.xmlUrl) },
                        modifier = Modifier.clickable(enabled = !busy) {
                            message = ""
                            feed = library.subscriptions.find { it.xmlUrl == match.xmlUrl }
                                ?: match.copy(folders = listOf("Uncategorized"))
                        })
                }
                item {
                    Row {
                        TextButton({ importing = true }, enabled = !busy) { Text("Import OPML") }
                        TextButton({ exportFile.launch("feeds.opml") }, enabled = !busy) { Text("Export OPML") }
                    }
                    OutlinedTextField(filter, { filter = it }, Modifier.fillMaxWidth(),
                        label = { Text("Filter folders and feeds") }, singleLine = true)
                }
                items(folders.filter { it.contains(filter, true) }) { name ->
                    ListItem(headlineContent = { Text(name) }, overlineContent = { Text("Folder") },
                        trailingContent = { Icon(Icons.Outlined.Edit, "Edit") },
                        modifier = Modifier.clickable(enabled = !busy) { message = ""; folder = name })
                }
                items(library.subscriptions.filter { it.title.contains(filter, true) }, key = { it.id }) { item ->
                    ListItem(headlineContent = { Text(item.title) },
                        supportingContent = { Text(item.folders.joinToString(" · ")) },
                        trailingContent = { Icon(Icons.Outlined.Edit, "Edit") },
                        modifier = Modifier.clickable(enabled = !busy) { message = ""; feed = item })
                }
            }
        }
    }
    if (importing) AlertDialog(
        onDismissRequest = { importing = false },
        title = { Text("Import OPML?") },
        text = { Text("This adds feeds and folders to your server, including previously unfollowed feeds.") },
        confirmButton = { TextButton({ importing = false; importFile.launch(arrayOf("*/*")) }) { Text("Choose file") } },
        dismissButton = { TextButton({ importing = false }) { Text("Cancel") } },
    )
    confirm?.let { prompt ->
        AlertDialog(
            onDismissRequest = { confirm = null },
            title = { Text(prompt) },
            confirmButton = {
                TextButton({
                    confirm = null
                    val id = feed?.id
                    if (id != null) update("DELETE", "/api/subscriptions/$id")
                    else update("POST", "/api/folders/delete", buildJsonObject { put("folder", folder) })
                }) { Text(if (feed != null) "Unfollow" else "Delete") }
            },
            dismissButton = { TextButton({ confirm = null }) { Text("Cancel") } },
        )
    }
}
