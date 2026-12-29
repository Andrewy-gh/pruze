package org.example.pruze

import org.jsoup.Jsoup
import org.junit.Assert.*
import org.junit.Test

class OrganizeTest {
    @Test fun highlightsTextWithoutRewritingAttributesOrTrustingMarkup() {
        val html = highlightHtml(
            """<a href="https://example.org/News">News news</a><p>&lt;img src=x&gt;</p>""",
            listOf("news", "<img src=x>", "")
        )
        val doc = Jsoup.parseBodyFragment(html)
        assertEquals(listOf("News", "news", "<img src=x>"), doc.select("mark").eachText())
        assertEquals("https://example.org/News", doc.select("a").attr("href"))
        assertTrue(doc.select("img").isEmpty())
    }
}
