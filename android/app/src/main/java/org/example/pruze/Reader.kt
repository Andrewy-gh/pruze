@file:OptIn(ExperimentalMaterial3Api::class)

package org.example.pruze

import android.content.Context
import android.net.Uri
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.delay
import android.text.format.DateUtils
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import coil.compose.AsyncImage
import kotlinx.coroutines.launch

@Composable
fun Reader(repo: Repository) {
    val library by repo.state.collectAsStateWithLifecycle()
    val destinations = rememberSaveableStateHolder()
    var connection by rememberSaveable { mutableStateOf(false) }
    Surface(Modifier.fillMaxSize()) {
        when {
            !library.loaded -> Box(contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            !library.connected || connection -> Connection(repo, library) { connection = false }
            else -> destinations.SaveableStateProvider(library.server) { Home(repo, library) { connection = true } }
        }
    }
}

@Composable
private fun Connection(repo: Repository, library: Library, close: () -> Unit) {
    var address by rememberSaveable { mutableStateOf(library.server) }
    var token by remember { mutableStateOf("") }
    val coroutine = rememberCoroutineScope()
    var disconnect by rememberSaveable { mutableStateOf<Int?>(null) }
    BackHandler(library.connected, close)
    Column(
        Modifier.safeDrawingPadding().imePadding().verticalScroll(rememberScrollState())
            .padding(24.dp).widthIn(max = 520.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterVertically),
    ) {
        Icon(Icons.Default.RssFeed, null, Modifier.size(44.dp), tint = MaterialTheme.colorScheme.primary)
        Text(if (library.connected) "Connection" else "Your feeds", style = MaterialTheme.typography.headlineLarge)
        Text("Enter your feed server address and its PRUZE_TOKEN to sync articles and reading progress.")
        OutlinedTextField(address, { address = it }, Modifier.fillMaxWidth(),
            label = { Text("Server address") }, placeholder = { Text("https://feeds.example.com") },
            singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
        OutlinedTextField(token, { token = it }, Modifier.fillMaxWidth(),
            label = { Text("Access token") }, visualTransformation = PasswordVisualTransformation(),
            singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
        if (address.trim().startsWith("http://", ignoreCase = true)) {
            Text("HTTP sends your token unencrypted. Use it only on a trusted local network.")
        }
        if (library.error.isNotBlank()) Text(library.error, color = MaterialTheme.colorScheme.error)
        Button(onClick = {
            coroutine.launch {
                repo.connect(address.trim(), token.trim())
                if (repo.state.value.connected && repo.state.value.error.isBlank()) close()
            }
        }, modifier = Modifier.fillMaxWidth(), enabled = !library.busy && address.isNotBlank()) {
            Text(if (library.busy) "Connecting…" else "Connect")
        }
        if (library.connected) {
            if (library.pending > 0) Text("Sync before disconnecting to keep your changes.")
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                TextButton(close) { Text("Cancel") }
                TextButton({ disconnect = library.pending }, enabled = !library.busy) {
                    Text("Disconnect", color = MaterialTheme.colorScheme.error)
                }
            }
        }
    }
    val pending = disconnect
    if (pending != null) AlertDialog(
        onDismissRequest = { disconnect = null },
        title = { Text("Disconnect from this server?") },
        text = {
            Text(if (pending > 0) "This permanently discards $pending unsynced changes and removes downloads from this device. Reconnect to the original server to keep these changes."
            else "This removes downloads from this device. Your subscriptions and reading state stay on the server.")
        },
        confirmButton = {
            TextButton({
                disconnect = null
                coroutine.launch {
                    repo.disconnect(pending)
                    if (!repo.state.value.connected) close()
                }
            }) { Text(if (pending > 0) "Discard and disconnect" else "Disconnect") }
        },
        dismissButton = { TextButton({ disconnect = null }) { Text("Cancel") } },
    )
}

private enum class Tab(val title: String, val icon: ImageVector, val scope: Scope?) {
    TODAY("Today", Icons.Outlined.Today, Scope.Today),
    FEEDS("Feeds", Icons.Default.RssFeed, null),
    LATER("Read Later", Icons.Outlined.BookmarkBorder, Scope.ReadLater)
}

@Composable
private fun Home(repo: Repository, library: Library, connection: () -> Unit) {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("reader", Context.MODE_PRIVATE) }
    var hide by remember { mutableStateOf(prefs.getBoolean("hideShorts", false)) }
    var exceptions by remember { mutableStateOf(prefs.getStringSet("exceptions", null).orEmpty()) }
    val settings = remember { ReaderSettings(prefs) }
    var tab by rememberSaveable { mutableStateOf(Tab.entries.first { it.title == settings.start }) }
    var managing by rememberSaveable { mutableStateOf(false) }
    var appearance by rememberSaveable { mutableStateOf(false) }
    var boardTools by rememberSaveable { mutableStateOf<String?>(null) }
    var articleTools by rememberSaveable { mutableStateOf<String?>(null) }
    var search by rememberSaveable { mutableStateOf<SearchFilter?>(null) }
    var detail by rememberSaveable { mutableStateOf<Scope?>(null) }
    val scope = detail ?: tab.scope
    var selected by rememberSaveable { mutableStateOf<String?>(null) }
    val layoutKey = "layout.$scope"
    var layout by remember(layoutKey) {
        mutableStateOf(LayoutMode.valueOf(prefs.getString(layoutKey, null) ?: "Magazine"))
    }
    var unread by rememberSaveable(scope) { mutableStateOf(false) }
    var oldest by rememberSaveable(scope) { mutableStateOf(false) }
    var visit by remember { mutableIntStateOf(0) }
    val article = selected?.let { id -> library.articles.find { it.id == id } }
    var menu by remember { mutableStateOf(false) }
    val coroutine = rememberCoroutineScope()
    val act: (Action) -> Unit = { action -> coroutine.launch { repo.act(action) } }
    var pulling by remember { mutableStateOf(false) }
    val queries = remember(library, hide, exceptions) { Queries(library, hide, exceptions) }
    val channel = (scope as? Scope.Feed)?.let { feed -> library.subscriptions.find { it.id == feed.id } }
    val directory = rememberSaveableStateHolder()
    val list = rememberSaveable(tab, scope, search, unread, oldest, saver = LazyListState.Saver) { LazyListState() }
    fun refresh() {
        if (pulling) return
        coroutine.launch {
            pulling = true
            try {
                repo.sync(refresh = true)
                visit++
                if (scope != null) list.scrollToItem(0)
            } finally {
                pulling = false
            }
        }
    }
    val back = {
        when {
            selected != null -> selected = null
            search != null -> search = null
            detail != null -> detail = null
            else -> tab = Tab.TODAY
        }
    }
    BackHandler(search != null || selected != null || detail != null || tab != Tab.TODAY, back)
    if (managing) {
        ManageSubscriptions(repo, library) { managing = false }
        return
    }
    if (appearance) Appearance(settings) { appearance = false }
    boardTools?.let { id ->
        BoardTools(library.boards.find { it.id == id }, act) { boardTools = null }
    }
    articleTools?.let { id ->
        library.articles.find { it.id == id }?.let {
            ArticleTools(it, library, act) { articleTools = null }
        }
    }
    val filter = search
    val filtered by produceState<List<Article>?>(null, filter, queries) {
        if (filter != null) {
            delay(180)
            value = withContext(Dispatchers.Default) {
                queries.search(filter.query, filter.place, filter.days, filter.titleOnly)
            }
        } else value = null
    }
    val stream = scope ?: Scope.All
    val matching = remember(queries, scope, unread, oldest) {
        if (scope == null) emptyList() else queries.articles(stream, unread, oldest)
    }
    // Keep just-read rows in the current visit so neither opening nor scrolling jumps
    // the unread stream. Pull to refresh to rebuild it.
    val pinned = remember(scope, unread, oldest, hide, exceptions, visit, library.lastRefreshAt, library.subscriptions) {
        if (scope == Scope.Today || unread) matching.mapTo(linkedSetOf()) { it.id } else emptySet()
    }
    val rows = remember(library.articles, pinned, matching) {
        if (pinned.isEmpty()) matching else {
            val index = library.articles.associateBy { it.id }
            val fresh = matching.filterNot { it.id in pinned }
            fresh + pinned.mapNotNull(index::get)
        }
    }
    if (article != null) {
        ArticleReader(repo, article, act, back, settings) { articleTools = article.id }
        return
    }
    Scaffold(
        topBar = {
            TopAppBar(title = {
                Text(if (search != null) "Search" else scope?.let(queries::title) ?: tab.title, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }, navigationIcon = {
                if (search != null || detail != null) IconButton(back) { Icon(Icons.AutoMirrored.Default.ArrowBack, "Back") }
            }, actions = {
                if (search == null) {
                    scope?.favoriteKey?.let { key ->
                        val pinnedHere = key in library.favorites
                        IconButton({
                            act(Action("favorites", phrases = if (pinnedHere) library.favorites - key else library.favorites + key))
                        }) {
                            if (pinnedHere) Icon(Icons.Default.Star, "Remove favorite")
                            else Icon(Icons.Outlined.StarBorder, "Add favorite")
                        }
                    }
                    IconButton({ search = SearchFilter() }) { Icon(Icons.Default.Search, "Search") }
                }
                IconButton({ menu = true }) { Icon(Icons.Default.MoreVert, "Options") }
                DropdownMenu(menu, { menu = false }) {
                    DropdownMenuItem(text = { Text("Refresh feeds") }, onClick = { menu = false; refresh() })
                    if (scope != null || search != null) {
                        LayoutMode.entries.forEach { option ->
                            DropdownMenuItem(text = { Text(option.name) }, trailingIcon = {
                                if (layout == option) Icon(Icons.Default.Check, "Selected")
                            }, onClick = {
                                layout = option
                                prefs.edit().putString(layoutKey, option.name).apply()
                                menu = false
                            })
                        }
                        HorizontalDivider()
                    }
                    if (scope != null && !scope.isCollection && scope != Scope.Today && search == null) {
                        DropdownMenuItem(text = { Text("Unread only") }, trailingIcon = { Checkbox(unread, null) },
                            onClick = { unread = !unread })
                        DropdownMenuItem(text = { Text("Oldest first") }, trailingIcon = { Checkbox(oldest, null) },
                            onClick = { oldest = !oldest })
                    }
                    DropdownMenuItem(text = { Text("Preferences") }, onClick = { menu = false; appearance = true })
                    DropdownMenuItem(text = { Text("Manage subscriptions") }, onClick = { menu = false; managing = true })
                    DropdownMenuItem(text = { Text("Hide YouTube Shorts") },
                        trailingIcon = { Checkbox(hide, null) }, onClick = {
                            hide = !hide
                            prefs.edit().putBoolean("hideShorts", hide).apply()
                        })
                    if (hide && channel?.isYouTube == true) {
                        val show = channel.id in exceptions
                        DropdownMenuItem(text = { Text("Show Shorts here") },
                            trailingIcon = { Checkbox(show, null) }, onClick = {
                                exceptions = if (show) exceptions - channel.id else exceptions + channel.id
                                prefs.edit().putStringSet("exceptions", exceptions).apply()
                            })
                    }
                    DropdownMenuItem(text = { Text("Connection") }, onClick = { menu = false; connection() })
                }
            })
        },
        bottomBar = {
            NavigationBar {
                Tab.entries.forEach { item ->
                    NavigationBarItem(tab == item, { search = null; detail = null; tab = item },
                        icon = { Icon(item.icon, null) }, label = { Text(item.title) })
                }
            }
        },
    ) { padding ->
        Column(Modifier.padding(padding)) {
            if (library.error.isNotBlank()) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(library.error, Modifier.weight(1f), color = MaterialTheme.colorScheme.error)
                    TextButton({ coroutine.launch { repo.sync(refresh = library.retryRefresh) } }) { Text("Retry") }
                }
            }
            if (library.pending > 0) Text("Waiting to sync · ${library.pending}",
                Modifier.padding(horizontal = 16.dp), style = MaterialTheme.typography.labelMedium)
            if (channel != null && channel.error.isNotBlank()) {
                Text(channel.error, Modifier.padding(16.dp), color = MaterialTheme.colorScheme.error)
            }
            if (filter != null) SearchBar(filter) { search = it }
            PullToRefreshBox(pulling || (library.refreshing && library.error.isBlank()), ::refresh, Modifier.fillMaxSize()) {
                if (scope == null && filter == null) {
                    directory.SaveableStateProvider("directory") {
                        Feeds(queries, rememberLazyListState(), library, { boardTools = it }, { managing = true }) { detail = it }
                    }
                } else if (filter != null && filtered == null) {
                    CircularProgressIndicator(Modifier.align(Alignment.Center))
                } else {
                    if (settings.mark && filter == null && (scope == Scope.Today || scope == Scope.All)) {
                        MarkOnScroll(list, rows, repo)
                    }
                    Stream(stream, queries, list, act, if (filter != null) filtered.orEmpty() else rows,
                        settings, layout, filter != null, { articleTools = it.id }) { item ->
                        selected = item.id
                        if (!item.isRead) act(Action("read", item.id, value = true))
                    }
                }
            }
        }
    }
}

@Composable
private fun Feeds(
    queries: Queries, list: LazyListState, library: Library, edit: (String) -> Unit, manage: () -> Unit, open: (Scope) -> Unit) {
    var expanded by rememberSaveable { mutableStateOf<String?>(null) }
    @Composable
    fun Destination(scope: Scope, icon: ImageVector, toggle: (@Composable () -> Unit)? = null) {
        val count = queries.count(scope)
        ListItem(
            headlineContent = { Text(queries.title(scope)) },
            leadingContent = { Icon(icon, null) },
            trailingContent = {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (count > 0) Text(count.toString(), color = MaterialTheme.colorScheme.primary)
                    toggle?.invoke()
                }
            },
            modifier = Modifier.clickable { open(scope) },
        )
    }
    LazyColumn(Modifier.fillMaxSize(), state = list) {
        item { Destination(Scope.All, Icons.Default.Inbox); HorizontalDivider() }
        item { Destination(Scope.RecentlyRead, Icons.Outlined.History) }
        item { Destination(Scope.Annotated, Icons.Outlined.EditNote) }
        if (queries.favorites.isNotEmpty()) {
            item { SectionLabel("Favorites") }
            items(queries.favorites) { Destination(it, Icons.Default.Star) }
        }
        item { SectionLabel("Boards") }
        items(library.boards) { board ->
            Destination(Scope.Board(board.id), Icons.Outlined.CollectionsBookmark) {
                IconButton({ edit(board.id) }) { Icon(Icons.Outlined.Edit, "Edit " + board.title) }
            }
        }
        item { TextButton({ edit("") }, Modifier.padding(start = 10.dp)) { Text("New board") } }
        item {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                SectionLabel("Folders")
                TextButton(manage) { Text("Manage") }
            }
        }
        if (queries.folders.isEmpty()) item { Text("No subscriptions yet", Modifier.padding(20.dp)) }
        queries.folders.forEach { (title, feeds) ->
            val shown = title == expanded
            item {
                Destination(Scope.Folder(title), Icons.Outlined.Folder) {
                    IconButton({ expanded = if (shown) null else title }) {
                        if (shown) Icon(Icons.Default.ExpandLess, "Collapse $title")
                        else Icon(Icons.Default.ExpandMore, "Expand $title")
                    }
                }
            }
            if (shown) items(feeds) {
                Box(Modifier.padding(start = 24.dp)) { Destination(Scope.Feed(it.id), Icons.Default.RssFeed) }
            }
        }
    }
}

@Composable
private fun Stream(
    scope: Scope, queries: Queries, list: LazyListState, act: (Action) -> Unit,
    articles: List<Article>, settings: ReaderSettings, layout: LayoutMode,
    searching: Boolean, tools: (Article) -> Unit, open: (Article) -> Unit,
) {
    val context = LocalContext.current
    LazyColumn(Modifier.fillMaxSize(), state = list) {
        if (articles.isEmpty()) item {
            Column(Modifier.fillParentMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally) {
                Text(if (searching) "No matches" else when (scope) {
                    Scope.Today -> "Caught up for today"
                    Scope.ReadLater -> "Nothing saved yet"
                    else -> "No articles here yet"
                }, style = MaterialTheme.typography.titleLarge)
                Text(if (searching) "Try another search." else if (scope == Scope.ReadLater) "Tap a bookmark to save an article." else "Pull down to refresh.",
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        items(articles, key = { it.id }) { article ->
            val save = { act(Action("saved", article.id, value = !article.isSaved)) }
            SwipeRow(settings, article, { gesture ->
                when (gesture) {
                    Gesture.Save -> save()
                    Gesture.Read -> act(Action("read", article.id, value = !article.isRead))
                    Gesture.Annotate -> tools(article)
                    Gesture.Website -> openLink(context, Uri.parse(article.link))
                    Gesture.Disabled -> Unit
                }
            }) {
                ArticleRow(article, queries.isUnread(article), layout, settings.compact, { open(article) }, save)
            }
            HorizontalDivider(Modifier.padding(horizontal = 16.dp), color = MaterialTheme.colorScheme.outlineVariant)
        }
    }
}

@Composable
private fun SectionLabel(label: String) {
    Text(label, Modifier.padding(16.dp), style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary)
}

@Composable
private fun ArticleRow(article: Article, unread: Boolean, layout: LayoutMode, compact: Boolean, open: () -> Unit, save: () -> Unit) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val gap = if (compact) 4.dp else 12.dp
    val hasImage = article.image.startsWith("https://")
    Column(Modifier.fillMaxWidth().clickable(onClick = open).padding(start = 16.dp, end = 4.dp, top = gap, bottom = gap)) {
        if (hasImage && layout == LayoutMode.Cards) {
            AsyncImage(article.image, null, Modifier.padding(end = 12.dp, bottom = gap)
                .fillMaxWidth().aspectRatio(1.91f).clip(MaterialTheme.shapes.large), contentScale = ContentScale.Crop)
        }
        Row {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                val age = DateUtils.getRelativeTimeSpanString(article.timestamp, System.currentTimeMillis(),
                    DateUtils.MINUTE_IN_MILLIS, DateUtils.FORMAT_ABBREV_RELATIVE)
                Text((if (unread) "●  " else "") + article.feedTitle + "  ·  " + age,
                    style = MaterialTheme.typography.labelMedium, color = if (unread) MaterialTheme.colorScheme.primary else muted)
                Text(article.title, style = MaterialTheme.typography.titleMedium,
                    fontWeight = if (unread) FontWeight.SemiBold else FontWeight.Normal,
                    color = if (unread) MaterialTheme.colorScheme.onSurface else muted)
                if (layout != LayoutMode.Titles && article.summary.isNotBlank()) Text(article.summary, style = MaterialTheme.typography.bodyMedium,
                    color = muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            Column(horizontalAlignment = Alignment.End) {
                if (layout == LayoutMode.Magazine && hasImage && LocalDensity.current.fontScale < 1.4f) {
                    AsyncImage(article.image, null, Modifier.padding(start = 12.dp, end = 12.dp, top = 6.dp)
                        .size(80.dp).clip(MaterialTheme.shapes.medium), contentScale = ContentScale.Crop)
                }
                Bookmark(article.isSaved, save)
            }
        }
    }
}

@Composable
internal fun Bookmark(saved: Boolean, save: () -> Unit) {
    IconButton(save) {
        if (saved) Icon(Icons.Filled.Bookmark, "Remove from Read Later", tint = MaterialTheme.colorScheme.primary)
        else Icon(Icons.Outlined.BookmarkBorder, "Save to Read Later")
    }
}
