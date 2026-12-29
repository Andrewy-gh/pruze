@file:OptIn(ExperimentalMaterial3Api::class)

package org.example.pruze

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.jsoup.Jsoup
import org.jsoup.safety.Safelist
import org.jsoup.nodes.Entities
import java.text.DateFormat
import java.util.Date

internal fun openLink(context: Context, uri: Uri) {
    if (uri.scheme !in setOf("https", "http") || uri.host.isNullOrBlank()) return
    try {
        context.startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
    } catch (_: ActivityNotFoundException) {
        Toast.makeText(context, "No browser available", Toast.LENGTH_SHORT).show()
    }
}

@Composable
internal fun ArticleReader(repo: Repository, article: Article, act: (Action) -> Unit, back: () -> Unit, preferences: ReaderSettings, annotate: () -> Unit) {
    val context = LocalContext.current
    val colors = MaterialTheme.colorScheme
    val scale = LocalDensity.current.fontScale
    val size = scale * preferences.size
    val font = preferences.face.css
    var retry by remember(article.id) { mutableIntStateOf(0) }
    var summaryOnly by remember(article.id) { mutableStateOf(false) }
    val page by produceState<String?>(null, retry, article.id, article.contentVersion, article.highlights, colors, size, font) {
        value = null
        summaryOnly = false
        val html = repo.content(article)
        summaryOnly = html.isBlank()
        value = withContext(Dispatchers.Default) { readerPage(article, html, colors, size, font) }
    }
    Scaffold(bottomBar = {
        if (summaryOnly) Surface {
            TextButton({ retry++ }, Modifier.fillMaxWidth().navigationBarsPadding()) {
                Text("Summary only · Retry download")
            }
        }
    }, topBar = {
        TopAppBar(title = {}, navigationIcon = {
            IconButton(back) { Icon(Icons.AutoMirrored.Default.ArrowBack, "Back") }
        }, actions = {
            IconButton({ act(Action("read", article.id, value = !article.isRead)) }) {
                if (article.isRead) Icon(Icons.Outlined.MarkEmailUnread, "Mark unread")
                else Icon(Icons.Outlined.MarkEmailRead, "Mark read")
            }
            IconButton(annotate) {
                if (article.note.isNotBlank() || article.highlights.isNotEmpty() || article.boardIds.isNotEmpty())
                    Icon(Icons.Outlined.EditNote, "Edit annotations and boards", tint = colors.primary)
                else Icon(Icons.Outlined.PostAdd, "Add notes, highlights or boards")
            }
            Bookmark(article.isSaved) { act(Action("saved", article.id, value = !article.isSaved)) }
            if (article.link.isNotBlank()) IconButton({ openLink(context, Uri.parse(article.link)) }) {
                Icon(Icons.Outlined.OpenInBrowser, "Open original article")
            }
        })
    }) { padding ->
        val document = page
        if (document == null) LinearProgressIndicator(Modifier.padding(padding).fillMaxWidth())
        else key(document) {
            AndroidView(
                modifier = Modifier.padding(padding).fillMaxSize(),
                factory = { ctx ->
                    WebView(ctx).apply {
                        setBackgroundColor(colors.surface.toArgb())
                        settings.javaScriptEnabled = false
                        settings.allowFileAccess = false
                        settings.allowContentAccess = false
                        settings.textZoom = 100
                        webViewClient = object : WebViewClient() {
                            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                                if (request.isForMainFrame && request.hasGesture()) openLink(ctx, request.url)
                                return true
                            }
                        }
                        loadDataWithBaseURL(null, document, "text/html", "utf-8", null)
                    }
                },
                onRelease = { it.destroy() },
            )
        }
    }
}

// Resolve relative URLs while cleaning, then render under an opaque origin instead of the
// publisher's origin. No scripts, forms, embedded frames, or publisher styles are allowed.
internal fun cleanBody(html: String, base: String): String = Jsoup.clean(
    html, base, Safelist.relaxed()
        .removeProtocols("a", "href", "ftp", "mailto")
        .removeProtocols("img", "src", "http"),
)

private fun readerPage(article: Article, html: String, colors: ColorScheme, size: Float, font: String): String {
    val content = cleanBody(html, article.link).ifBlank { "<p>${Entities.escape(article.summary)}</p>" }
    val date = DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(article.timestamp))
    val byline = listOf(article.author.takeUnless { it == article.feedTitle }.orEmpty(), date)
        .filter(String::isNotBlank).joinToString(" · ")
    fun css(color: androidx.compose.ui.graphics.Color) = "#%06x".format(color.toArgb() and 0xffffff)
    return """
        <!doctype html><html><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
        <style>
        * { max-width:100%; box-sizing:border-box }
        body { margin:auto; max-width:42em; padding:8px 20px 96px; font:${size}px/1.6 $font;
               overflow-wrap:anywhere; background:${css(colors.surface)}; color:${css(colors.onSurface)} }
        header { margin-bottom:28px; font-size:.85em; color:${css(colors.onSurfaceVariant)} }
        h1,h2,h3 { line-height:1.22; color:${css(colors.onSurface)} }
        h1 { margin:.35em 0; font-size:1.85em; letter-spacing:-.02em }
        a,header strong { color:${css(colors.primary)} }
        img { height:auto; border-radius:8px }
        pre,table { display:block; overflow:auto }
        blockquote { margin:1em 0; padding-left:1em; border-left:3px solid ${css(colors.outlineVariant)} }
        </style></head>
        <body dir="auto"><header><strong>${Entities.escape(article.feedTitle)}</strong>
        <h1>${Entities.escape(article.title)}</h1>${Entities.escape(byline)}</header>
        <main>${highlightHtml(content, article.highlights)}</main></body></html>
    """.trimIndent()
}
