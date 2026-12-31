import assert from "node:assert/strict";
import test from "node:test";
import { extractNewsletterIssue } from "./full-text.js";

const link = "https://example.test/tech/2026-01-05";
const lead = `<section><header><h3></h3></header><article>
  <a href="https://sponsor.test/start?id=42&amp;amp;plan=basic"><h3>New tools (Sponsor)</h3></a>
  <div class="newsletter-html"><p>Try a <b>different</b> workflow.</p><p>See <a href="/trial">terms</a>.</p>
  <img src="https://tracker.test/pixel"><script>throw Error("no")</script></div></article></section>`;
const news = `<section><header><h3>Tools &amp; data</h3></header><article>
  <a href="/story?id=7"><h3>Local maps (4 minute read)</h3></a>
  <div class="newsletter-html">A map with <em>two</em> layers.<span hidden>hidden</span></div>
  </article></section>`;

function extract(html: string) {
  return extractNewsletterIssue(link + "?utm_source=feed&gclid=test", 30000, async url => {
    assert.equal(url, link);
    return { bytes: Buffer.from(html), url, type: "text/html; charset=utf-8" };
  });
}

test("structured issue retains the sponsor lead, editorial text, section order, timing and story IDs", async () => {
  const result = await extract(lead + news);
  assert.deepEqual(result, { partial: false, sections: [
    { title: "", stories: [{ title: "New tools (Sponsor)", link: "https://sponsor.test/start?id=42&plan=basic",
      references: [{ label: "terms", link: "https://example.test/trial" }], sponsored: true, summary: "Try a different workflow. See terms.", readingTime: "" }] },
    { title: "Tools & data", stories: [{ title: "Local maps", link: "https://example.test/story?id=7",
      references: [], sponsored: false, summary: "A map with two layers.", readingTime: "4 minute read" }] }
  ] });
});

test("incomplete sponsor and unusable destinations signal fallback without inventing text", async () => {
  const broken = lead.replace(/<div[\s\S]*<\/div>/, "");
  const result = await extract(broken + news + news.replace("/story?id=7", "javascript:alert(1)"));
  assert.equal(result.partial, true);
  assert.equal(result.sections.length, 1);
  assert.equal(result.sections[0].stories[0].title, "Local maps");
  await assert.rejects(extract(broken), { code: "empty" });
});

test("restricted and unstructured pages use the original issue fallback", async () => {
  await assert.rejects(extract("<main><p>Subscribers only</p></main>" + news), { code: "restricted" });
  await assert.rejects(extract("<main>Only a headline</main>"), { code: "empty" });
});
