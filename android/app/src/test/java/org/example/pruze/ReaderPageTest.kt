package org.example.pruze

import org.jsoup.Jsoup
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ReaderPageTest {
    @Test fun preservesReadableContentAndResolvesRelativeLinks() {
        val html = cleanBody("""
            <p>Keep <em>this</em> <a href="../other">link</a></p>
            <img src="/hero.jpg">
        """, "https://example.org/posts/article")
        val body = Jsoup.parseBodyFragment(html)
        assertEquals("Keep this link", body.text())
        assertEquals("https://example.org/other", body.select("a").attr("href"))
        assertEquals("https://example.org/hero.jpg", body.select("img").attr("src"))
    }

    @Test fun removesExecutableContentAndUnsafeUrls() {
        val html = cleanBody("""
            <meta http-equiv="refresh" content="0;URL=https://example.org">
            <style>p { color: red }</style>
            <form action="/evil"><input name="token"></form>
            <script>alert(1)</script><iframe src="https://example.org"></iframe>
            <p style="display:none" onclick="alert(1)">Safe</p>
            <a href="javascript:alert(1)">JS</a><a href="file:///etc/passwd">File</a>
            <a href="intent://open">Launch</a>
            <img src="http://example.org/image" onerror="alert(1)"><img src="content://private">
        """, "https://example.org")
        val body = Jsoup.parseBodyFragment(html)
        assertTrue(body.select("meta,style,form,input,script,iframe,[style],[onclick],[onerror],[href],[src]").isEmpty())
        assertEquals("Safe", body.select("p").text())
    }
}
