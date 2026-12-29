package org.example.pruze

import android.content.Context
import androidx.room.Room
import androidx.room.withTransaction
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import java.io.File
import java.io.IOException

/** One instance per process, shared by the app and background jobs. */
class Repository(context: Context) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val database = Room.databaseBuilder(
        context.applicationContext, FeedDatabase::class.java, "feeds.db"
    ).build()
    private val dao = database.feeds()
    private val directory = File(context.noBackupFilesDir, "articles")
    private val current = MutableStateFlow(Library())
    val state: StateFlow<Library> = current

    // Exchange serializes server requests that can change the cursor. Local edits
    // only need the shorter storage lock and remain usable while offline.
    private val exchange = Mutex()
    private val storage = Mutex()
    @Volatile private var client: FeedClient? = null
    private var metadata: Changes? = null
    private var articles = emptyList<Article>()
    private var scheduled: Job? = null
    private var downloads: Job? = null

    private val restored = scope.async {
        try {
            dao.session()?.let {
                metadata = wire.decodeFromString<Changes>(it.metadata)
                articles = dao.articles().map { row -> wire.decodeFromString<Article>(row.json) }
                    .sortedByDescending { row -> row.timestamp }
                client = FeedClient(it.server, it.token)
            }
            publish(dao.edits().actions())
        } catch (failure: Exception) {
            current.value = Library(loaded = true, error = "Could not read the offline library.")
            throw failure
        }
    }

    private fun List<Edit>.actions() = map { wire.decodeFromString<Action>(it.json) }

    private fun publish(edits: List<Action>) {
        val meta = metadata
        val view = Library(
            articles = articles,
            subscriptions = meta?.subscriptions.orEmpty(),
            boards = meta?.boards.orEmpty(),
            favorites = meta?.favorites.orEmpty(),
            connected = client != null,
            pending = edits.size,
            server = client?.server.orEmpty(),
            loaded = true,
            refreshing = meta?.refreshing == true,
            lastRefreshAt = meta?.lastRefreshAt ?: 0,
        ).overlay(edits)
        current.update {
            view.copy(busy = it.busy, error = it.error,
                retryRefresh = it.retryRefresh && it.connected && it.server == view.server)
        }
    }

    private suspend fun attempt(block: suspend () -> Unit) = withContext(Dispatchers.IO) {
        try {
            restored.await()
            block()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (problem: Exception) {
            val error = when (problem) {
                is FeedFailure -> problem.message.orEmpty()
                is SerializationException -> "Check that this is a compatible feed server."
                is IOException -> "Server unreachable. Offline changes will sync when you reconnect."
                else -> "Could not update the local library."
            }
            current.update { it.copy(error = error) }
        }
    }

    private suspend fun changing(block: suspend () -> Unit) = attempt {
        exchange.withLock {
            current.update { it.copy(busy = true, error = "") }
            try {
                block()
            } finally {
                current.update { it.copy(busy = false) }
            }
        }
    }

    suspend fun connect(url: String, token: String) = changing {
        val next = FeedClient(serverAddress(url), token.trim())
        val response = next.sync(null)
        val different = response.epoch != metadata?.epoch
        save(next, response, through = 0)
        polling?.cancel()
        polling = null
        if (different) current.update { it.copy(retryRefresh = false) }
        if (response.refreshing) pollRefresh(next)
        if (current.value.pending > 0 || current.value.retryRefresh) scope.launch { sync() }
    }

    suspend fun disconnect(confirmedPending: Int) = changing {
        storage.withLock {
            if (current.value.pending != confirmedPending) {
                throw FeedFailure("Pending changes have changed. Confirm disconnect again.")
            }
            database.withTransaction {
                dao.confirm(Long.MAX_VALUE)
                dao.forget()
                articles.map { it.id }.chunked(500).forEach { dao.remove(it) }
            }
            downloads?.cancel()
            polling?.cancel()
            scheduled?.cancel()
            client = null
            metadata = null
            articles = emptyList()
            directory.deleteRecursively()
            publish(emptyList())
        }
    }

    suspend fun act(action: Action) = act(listOf(action))

    suspend fun act(actions: List<Action>) = attempt {
        if (actions.isEmpty()) return@attempt
        storage.withLock {
            if (client == null) throw FeedFailure("Connect to a server first.")
            dao.enqueue(actions.map { Edit(wire.encodeToString(it)) })
            current.update { it.overlay(actions).copy(pending = it.pending + actions.size) }
            scheduled?.cancel()
            scheduled = scope.launch {
                delay(500)
                scope.launch { sync() }
            }
        }
    }

    suspend fun sync(refresh: Boolean = false) = changing {
        val api = client ?: return@changing
        if (refresh) current.update { it.copy(retryRefresh = true) }
        val batch = dao.edits()
        val refused = api.sendPending(checkNotNull(metadata), batch.actions())
        save(api, api.sync(metadata), batch.lastOrNull()?.sequence ?: 0)
        if (refused > 0) {
            current.update { it.copy(error = "The server declined $refused changes. Check your edits.") }
        }
        if (current.value.retryRefresh) {
            api.request("POST", "/api/refresh")
            current.update { it.copy(refreshing = true, retryRefresh = false) }
        }
        if (refresh || current.value.refreshing) pollRefresh(api)
    }

    private var polling: Job? = null

    private fun pollRefresh(api: FeedClient) {
        if (polling?.isActive == true) return
        polling = scope.launch {
            var interval = 2_000L
            while (true) {
                delay(interval)
                interval = (interval + 1_000L).coerceAtMost(15_000L)
                if (client !== api) return@launch
                sync()
                if (!current.value.refreshing || current.value.error.isNotBlank()) return@launch
            }
        }
    }

    private suspend fun save(api: FeedClient, changes: Changes, through: Long) {
        storage.withLock {
            // act() can enqueue while the GET is in flight. Re-read the queue under
            // its lock before changing the session, confirming edits or replacing rows.
            val switching = changes.epoch != metadata?.epoch
            val pending = changes.pendingAfterPull(metadata, dao.edits(), through).actions()
            val previous = articles.associateBy { it.id }
            val merged = changes.merge(articles, pending, System.currentTimeMillis())
            val removed = previous.keys - merged.map { it.id }.toSet()
            val updated = merged.filter { previous[it.id] != it }
            val meta = changes.copy(articles = emptyList())
            // A crash must never advance the cursor without the matching rows,
            // or discard an outbox batch before the authoritative pull lands.
            database.withTransaction {
                dao.save(Session(api.server, api.token, wire.encodeToString(meta)))
                dao.confirm(through)
                removed.chunked(500).forEach { dao.remove(it) }
                dao.put(updated.map { CachedArticle(it.id, wire.encodeToString(it)) })
            }
            metadata = meta
            articles = merged
            client = api
            publish(pending)
            if (switching) directory.deleteRecursively()
            if (updated.isNotEmpty() || removed.isNotEmpty() || downloads?.isActive != true) {
                downloads?.cancel()
                downloads = scope.launch { prefetch(api, current.value.articles) }
            }
        }
    }

    suspend fun request(method: String, path: String, body: String = "{}"): String =
        withContext(Dispatchers.IO) {
            restored.await()
            exchange.withLock {
                val api = client ?: throw FeedFailure("Connect to a server first.")
                api.request(method, path, body)
            }
        }

    private fun filename(article: Article): String {
        require(article.id.matches(Regex("[A-Za-z0-9_]+")))
        require(article.contentVersion.matches(Regex("[A-Za-z0-9_]+")))
        return "${article.id}.${article.contentVersion}"
    }

    suspend fun content(article: Article): String = withContext(Dispatchers.IO) {
        try {
            restored.await()
            val api = client ?: return@withContext ""
            load(api, article)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            ""
        }
    }

    private suspend fun load(api: FeedClient, article: Article): String {
        val file = File(directory, filename(article))
        if (file.isFile) file.readText().takeIf { it.isNotBlank() }?.let { return it }
        val html = api.content(article)
        if (html.isBlank()) return ""
        storage.withLock {
            if (api !== client || articles.none { it.id == article.id && it.contentVersion == article.contentVersion }) {
                return ""
            }
            directory.mkdirs()
            val temp = File.createTempFile("download", ".tmp", directory)
            try {
                temp.writeText(html)
                temp.renameTo(file)
            } finally {
                temp.delete()
            }
        }
        return html
    }

    private suspend fun prefetch(api: FeedClient, rows: List<Article>) {
        val keep = rows.mapTo(hashSetOf()) { filename(it) }
        storage.withLock {
            if (api !== client) return
            directory.listFiles()?.filterNot { it.name in keep }?.forEach { it.delete() }
        }
        val candidates = rows.filter { it.isSaved } +
            rows.filter { !it.isSaved && !it.isRead && !it.isBackfill }.take(40)
        for (article in candidates) {
            if (api !== client) return
            try {
                load(api, article)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: FeedFailure) {
                // A removed article need not prevent the rest from downloading.
            } catch (_: Exception) {
                return
            }
        }
    }
}

internal fun Changes.pendingAfterPull(previous: Changes?, queue: List<Edit>, through: Long): List<Edit> {
    if (previous != null && epoch != previous.epoch && queue.isNotEmpty()) {
        throw FeedFailure("Reconnect to the original library to sync, or disconnect to discard unsynced changes.")
    }
    return queue.filter { it.sequence > through }
}
