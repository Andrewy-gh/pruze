import test from "node:test";
import assert from "node:assert/strict";
import { feedAddress, normalizeArticles, parseSubscriptions, renderOpml } from "./feed-model.js";
import type { Subscription } from "./types.js";

const subscription: Subscription = {
  id: "sub_1",
  title: "Example Feed",
  folder: "Product",
  xmlUrl: "https://example.com/feed.xml",
  htmlUrl: "https://example.com"
};

test("parseSubscriptions preserves folder ownership and stable subscription ids", () => {
  const opml = `
    <opml><body>
      <outline text="Product">
        <outline type="rss" title="Example Feed" xmlUrl="https://example.com/feed.xml" htmlUrl="https://example.com" />
      </outline>
    </body></opml>
  `;

  assert.deepEqual(parseSubscriptions(opml), [
    {
      id: "sub_7a775db75c1d6d17",
      title: "Example Feed",
      folder: "Product",
      folders: ["Product"],
      xmlUrl: "https://example.com/feed.xml",
      htmlUrl: "https://example.com"
    }
  ]);
});

test("normalizeArticles prefers feed guid and dedupes within a subscription", () => {
  const xml = `
    <rss><channel>
      <item>
        <guid>same-guid</guid>
        <title>First title</title>
        <link>https://example.com/articles/first?utm_source=feed</link>
        <description><![CDATA[<p>First summary</p>]]></description>
        <pubDate>Fri, 01 May 2026 12:00:00 GMT</pubDate>
      </item>
      <item>
        <guid>same-guid</guid>
        <title>Duplicate title</title>
        <link>https://example.com/articles/duplicate</link>
      </item>
    </channel></rss>
  `;

  const articles = normalizeArticles(xml, subscription, new Date("2026-05-17T00:00:00Z"));

  assert.equal(articles.length, 1);
  assert.equal(articles[0].id, "art_3063b574c52f7b64");
  assert.equal(articles[0].sourceIdKind, "feed_guid");
  assert.equal(articles[0].sourceIdValue, "same-guid");
  assert.equal(articles[0].summary, "First summary");
});

test("normalizeArticles keeps the first 100 entries in a large feed document", () => {
  const items = Array.from({ length: 105 }, (_, index) => `<item><guid>${index + 1}</guid></item>`);
  const articles = normalizeArticles(`<rss><channel>${items.join("")}</channel></rss>`, subscription);

  assert.deepEqual(articles.map(({ sourceIdValue }) => sourceIdValue), items.slice(0, 100).map((_, index) => String(index + 1)));
});

test("normalizeArticles falls back from canonical URL to fingerprint", () => {
  const xml = `
    <feed>
      <entry>
        <title>URL article</title>
        <link rel="alternate" href="https://example.com/url-article#comments" />
      </entry>
      <entry>
        <title>Fingerprint article</title>
        <summary>No usable source identity from publisher.</summary>
      </entry>
    </feed>
  `;

  const articles = normalizeArticles(xml, subscription);

  assert.equal(articles[0].sourceIdKind, "canonical_url");
  assert.equal(articles[0].sourceIdValue, "https://example.com/url-article");
  assert.equal(articles[1].sourceIdKind, "fingerprint");
});

test("normalizeArticles prefers a YouTube thumbnail to the preceding player URL", () => {
  const [article] = normalizeArticles(`
    <feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015"
      xmlns:media="http://search.yahoo.com/mrss/">
      <entry>
        <id>yt:video:DemoClip000</id>
        <yt:videoId>DemoClip000</yt:videoId>
        <title>Example video</title>
        <link rel="alternate" href="https://www.youtube.com/watch?v=DemoClip000"/>
        <published>2026-05-01T12:00:00Z</published>
        <media:group>
          <media:title>Example video</media:title>
          <media:content url="https://www.youtube.com/v/DemoClip000?version=3"
            type="application/x-shockwave-flash" width="640" height="390"/>
          <media:thumbnail width='480' url = 'https://i.ytimg.com/vi/DemoClip000/hqdefault.jpg' height='360'/>
          <media:description>Example description</media:description>
        </media:group>
      </entry>
    </feed>`, subscription);

  assert.equal(article.image, "https://i.ytimg.com/vi/DemoClip000/hqdefault.jpg");
});

test("normalizeArticles uses only image media content and retains the image fallbacks", () => {
  const cases = [
    { media: `<media:content type='image/jpeg' url = "https://example.com/mime"/>`, image: "https://example.com/mime" },
    { media: `<media:content url='https://example.com/medium' medium = 'image'/>`, image: "https://example.com/medium" },
    { media: `<media:content url="https://example.com/photo.JPG?size=2"/>`, image: "https://example.com/photo.JPG?size=2" },
    { media: `<media:content url="https://example.com/video.jpg" type='video/mp4'/>`, image: "" },
    { media: `<media:content url="https://example.com/video.jpg" medium='video'/>`, image: "" },
    {
      media: `<media:content url='https://example.com/player?file=photo.jpg'/>
        <enclosure type = 'image/png' length="123" url='https://example.com/enclosure.png'/>`,
      image: "https://example.com/enclosure.png"
    },
    {
      media: `<media:content type='video/mp4' url="https://example.com/video.mp4"/>
        <description><![CDATA[<img alt="example" src = 'https://example.com/body.png'>]]></description>`,
      image: "https://example.com/body.png"
    }
  ];
  const xml = `<rss><channel>${cases.map(({ media }, index) =>
    `<item><guid>${index}</guid>${media}</item>`
  ).join("")}</channel></rss>`;

  assert.deepEqual(normalizeArticles(xml, subscription).map(({ image }) => image), cases.map(({ image }) => image));
});

test("parseSubscriptions keeps apostrophes and top-level feeds through export", () => {
  const parsed = parseSubscriptions(`<opml><body>
    <outline type="rss" text="Loose" xmlUrl="https://loose.example/feed"/>
    <outline text="Rock &amp; Roll"><outline type="rss" title="Josh's blog" xmlUrl="https://josh.example/rss"/></outline>
  </body></opml>`);
  assert.deepEqual(
    parsed.map(({ title, folder }) => ({ title, folder })),
    [
      { title: "Loose", folder: "Uncategorized" },
      { title: "Josh's blog", folder: "Rock & Roll" }
    ]
  );
  assert.deepEqual(parseSubscriptions(renderOpml(parsed)), parsed);
});

test("normalizeArticles decodes entities once and strips active content", () => {
  const [article] = normalizeArticles(
    `<rss><item><guid>1</guid><title>It&#8217;s &amp;lt;b&amp;gt; &amp; more</title>
      <content:encoded><![CDATA[<p onclick="x()">Hi</p><script>alert(1)</script><iframe src="x"></iframe>]]></content:encoded>
    </item></rss>`,
    subscription
  );
  assert.equal(article.title, "It’s <b> & more");
  assert.equal(article.contentHtml, '<p onclick="x()">Hi</p>');
  assert.equal(article.summary, "Hi");
});

test("XHTML content keeps its escaped code samples", () => {
  const [article] = normalizeArticles(
    `<feed><entry><id>1</id><title>Buttons</title><content type="xhtml"><div>
      <pre>&lt;button&gt;Save&lt;/button&gt;</pre></div></content></entry></feed>`,
    subscription
  );
  assert.match(article.contentHtml, /<pre>&lt;button&gt;Save&lt;\/button&gt;<\/pre>/);
  assert.equal(article.summary, "<button>Save</button>");
});

test("YouTube playlist pages are fetched from the playlist's feed", () => {
  const feed = "https://www.youtube.com/feeds/videos.xml?playlist_id=PL_DemoList_123";
  assert.equal(feedAddress("https://www.youtube.com/playlist?list=PL_DemoList_123"), feed);
  assert.equal(feedAddress(feed), feed);
  assert.equal(feedAddress("https://example.com/playlist?list=1"), "https://example.com/playlist?list=1");
});

test("a video's plain text description becomes its summary and body", () => {
  const [article] = normalizeArticles(
    `<feed><entry><id>yt:video:1</id><title>Video</title><media:group>
      <media:description>Tom &amp; &lt;Jerry&gt;\nPart two</media:description></media:group></entry></feed>`,
    subscription
  );
  assert.equal(article.contentHtml, "<p>Tom &amp; &lt;Jerry&gt;<br>Part two</p>");
  assert.equal(article.summary, "Tom & <Jerry> Part two");
});

test("relative links and images resolve without changing the article's identity", () => {
  const [article] = normalizeArticles(
    `<rss><channel><link>https://blog.example/</link><item><title>Post</title><link>/posts/one</link>
      <description><![CDATA[<img src="/cover.png">]]></description></item></channel></rss>`,
    subscription
  );
  assert.equal(article.link, "https://blog.example/posts/one");
  assert.equal(article.image, "https://blog.example/cover.png");
  assert.equal(article.sourceIdValue, "/posts/one");
});

test("accented letters written as named entities are decoded with their case", () => {
  const [article] = normalizeArticles(
    "<rss><item><guid>1</guid><title><![CDATA[Totensch&auml;del &Auml; &frac12; &unknown;]]></title></item></rss>",
    subscription
  );
  assert.equal(article.title, "Totenschädel Ä ½ &unknown;");
});

test("duplicate outlines keep the first title and each feed's own folder order", () => {
  const parsed = parseSubscriptions(`<opml><body>
    <outline text="A &amp; B">
      <outline title="First" xmlUrl="https://one.example/rss"/>
      <outline title="Ignored" xmlUrl="https://one.example/rss"/>
    </outline>
    <outline text="Tech">
      <outline xmlUrl="https://two.example/rss"/>
      <outline xmlUrl="https://one.example/rss"/>
    </outline>
    <outline text="A &amp; B"><outline xmlUrl="https://two.example/rss"/></outline>
  </body></opml>`);
  assert.equal(parsed[0].title, "First");
  assert.deepEqual(parsed.map((feed) => feed.folders), [["A & B", "Tech"], ["Tech", "A & B"]]);
  assert.deepEqual(parseSubscriptions(renderOpml(parsed)), parsed);
});
