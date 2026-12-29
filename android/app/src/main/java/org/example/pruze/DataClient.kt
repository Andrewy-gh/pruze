package org.example.pruze

import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.util.concurrent.TimeUnit

private val http = OkHttpClient.Builder()
    .followRedirects(false)
    .followSslRedirects(false)
    .callTimeout(45, TimeUnit.SECONDS)
    .build()

internal class FeedFailure(message: String) : IOException(message)

private fun isLocal(host: String): Boolean {
    if (host == "localhost" || host == "::1" || host.endsWith(".local")) return true
    val parts = host.split('.').map { it.toIntOrNull() ?: return false }
    if (parts.size != 4 || parts.any { it !in 0..255 }) return false
    return parts[0] == 10 || parts[0] == 127 ||
        (parts[0] == 192 && parts[1] == 168) || (parts[0] == 172 && parts[1] in 16..31)
}

internal fun serverAddress(input: String): String {
    val value = input.trim()
    val url = (if ("://" in value) value else "https://$value").toHttpUrlOrNull()
    if (url == null || url.username.isNotEmpty() || url.password.isNotEmpty() ||
        url.query != null || url.fragment != null || url.encodedPath != "/"
    ) throw FeedFailure("Enter the server address without a path or access token.")
    if (!url.isHttps && !isLocal(url.host)) throw FeedFailure("Use HTTPS outside your home network.")
    return url.toString().trimEnd('/')
}

@Serializable
private data class Submission(val actions: List<Action>)

@Serializable
private data class Receipt(val applied: Int, val rejected: Int)

@Serializable
private data class Content(val html: String)

internal class FeedClient(val server: String, val token: String) {
    fun request(method: String, path: String, body: String = "{}"): String {
        require(path.startsWith("/api/"))
        val request = Request.Builder().url(server + path)
        if (token.isNotBlank()) request.header("Authorization", "Bearer $token")
        val payload = if (method == "GET") null else body.toRequestBody("application/json".toMediaType())
        http.newCall(request.method(method, payload).build()).execute().use { response ->
            when {
                response.code == 401 -> throw FeedFailure("Check the server access token.")
                !response.isSuccessful -> throw FeedFailure("Server request failed (HTTP ${response.code}).")
            }
            return response.body?.string().orEmpty()
        }
    }

    fun sync(meta: Changes?): Changes {
        val url = "$server/api/sync".toHttpUrlOrNull()!!.newBuilder()
            .addQueryParameter("epoch", meta?.epoch.orEmpty())
            .addQueryParameter("cursor", (meta?.cursor ?: 0).toString())
            .build()
        return wire.decodeFromString(request("GET", url.toString().removePrefix(server)))
    }

    fun sendPending(meta: Changes, edits: List<Action>): Int {
        if (edits.isEmpty()) return 0
        if (sync(meta).epoch != meta.epoch) {
            throw FeedFailure("The server library changed. Reconnect to the original server to sync or disconnect to discard unsynced changes.")
        }
        return send(edits)
    }

    fun send(edits: List<Action>): Int {
        var refused = 0
        for (batch in edits.chunked(100)) {
            val response = request("POST", "/api/actions", wire.encodeToString(Submission(batch)))
            val receipt = wire.decodeFromString<Receipt>(response)
            if (receipt.applied + receipt.rejected != batch.size) {
                throw FeedFailure("The server did not confirm every change.")
            }
            refused += receipt.rejected
        }
        return refused
    }

    fun content(article: Article): String = wire.decodeFromString<Content>(
        request("GET", "/api/articles/${article.id}/content")
    ).html
}
