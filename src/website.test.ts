import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "./store.js";
import { extractSite, followSite, parseSitePage, saveSite } from "./website.js";

const rule = { url: "https://example.test/", selector: "#posts", monitor: false };
const page = (body: string, other = "") => "<main id=posts>" + body + "</main><aside>" + other + "</aside>";
test("only new links enter a generated subscription", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const a = '<a href="/a">A</a>';
  const id = followSite(store,rule,extractSite(page(a),rule),"News");
  for (let i=0;i<3;i++) saveSite(store,store.subscription(id)!,rule,extractSite(page(a+a+'<a href="/b">B</a>'),rule));
  assert.equal(store.articles(id).length,2);
});
test("monitor ignores siblings and reports each transition including reversion", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const watch = { ...rule, monitor: true };
  const id = followSite(store,watch,extractSite(page("A"),watch),"News");
  for (const text of ["A","B","B","A"]) saveSite(store,store.subscription(id)!,watch,extractSite(page(text,"changed"),watch));
  assert.equal(store.articles(id).length,2);
});
test("publisher feeds, article lists, metadata and sitemap fallbacks", () => {
  for (const text of ['{"items":[{"url":"/a"}]}','<article><a href="/a">A</a></article>',
    '<script type="application/ld+json">{"url":"/a"}</script>',"<urlset><url><loc>https://example.test/a</loc></url></urlset>"]) {
    assert.equal(extractSite(text,{...rule,selector:""}).entries[0].link,rule.url+"a");
  }
});

import { alerts, repairSite } from "./website.js";
import { Refresher } from "./feed-fetcher.js";

test("repeated empty extractions signal once, repair keeps identity and reading state", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  let html = page('<a href="/a">Story</a>');
  const id = followSite(store,rule,extractSite(html,rule),"News");
  const refresh = new Refresher(store,{ inspectSite: async r => extractSite(html,r) });
  const sub = store.subscription(id)!;
  const articleId = store.articles(id)[0].id;
  store.apply([{kind:"read",value:true,at:Date.now(),id:"mark",articleId}]);
  for (let i=0;i<3;i++) await refresh.refresh([sub]);
  assert.equal(alerts(store).length,0);
  const success = store.subscription(id)!.updatedAt;
  html = html.replace("posts","stories");
  await refresh.refresh([sub]);
  assert.equal(alerts(store).length,0);
  for (let i=0;i<3;i++) await refresh.refresh([sub]);
  assert.equal(alerts(store).length,1);
  assert.equal(alerts(store)[0].updatedAt,success);
  const fixed = { ...rule,selector:"#stories" };
  const result = extractSite(html,fixed);
  assert.equal(result.entries.length,1);
  assert.equal(alerts(store).length,1);
  repairSite(store,id,fixed,result);
  await refresh.refresh([sub]);
  assert.equal(alerts(store).length,0);
  assert.equal(store.subscription(id)!.error,"");
  assert.equal(store.articles(id).length,1);
  assert.equal(store.article(articleId)?.isRead,true);
});

test("restricted page metadata cannot populate a public list", () => {
  assert.throws(() => extractSite(page('<p>Subscribers only</p><a href="/a">A</a>'),rule),/Restricted/);
});

test("anonymous shifts stop extraction and stable IDs survive preview truncation", () => {
  const markup = '<section><a href="/a">First</a></section>';
  const automatic = { ...rule,selector:"" };
  const [target] = extractSite(markup,automatic).areas;
  assert.equal(extractSite(markup+markup,{...rule,selector:target.selector}).entries.length,0);
  assert.equal(extractSite(markup.repeat(85)+page(markup),rule).entries.length,1);
});

test("publisher base, fragment links and structured stories survive without bylines", () => {
  const html = '<base href="/posts/"><script type="application/ld+json">{"url":"/other"}</script>' +
    ["a","b"].map(x => '<article><a href="/author">Author</a><h2><a href="story#'+x+'">Story</a></h2></article>').join("");
  const {entries} = extractSite(html,{...rule,selector:""});
  assert.deepEqual(entries.map(e => e.link),["other","posts/story#a","posts/story#b"].map(p => rule.url+p));
});

test("JSON item identity survives permalink edits and linkless text stays inert", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const feed = {...rule,selector:""};
  const read = (url?: string) => extractSite(JSON.stringify({items:[{id:"same",url,content_text:"<img>"}]}),feed);
  const id = followSite(store,feed,read(),"News");
  assert.match(store.articles(id)[0].contentHtml,/&lt;img&gt;/);
  for (const path of ["/a","/b"]) saveSite(store,store.subscription(id)!,feed,read(path));
  assert.equal(store.articles(id).length,1);
  assert.equal(store.articles(id)[0].link,rule.url+"b");
});

test("monitor repair resets the baseline and changes retain the whole text", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const watch = {...rule,monitor:true};
  const id = followSite(store,watch,extractSite(page("A"),watch),"News");
  const next = {...watch,selector:"#new"};
  const read = (suffix:string) => extractSite('<main id="new">'+"x".repeat(400)+suffix+"</main>",next);
  repairSite(store,id,next,read("B"));
  assert.equal(store.articles(id).length,0);
  saveSite(store,store.subscription(id)!,next,read("C"));
  assert.match(store.articles(id)[0].contentHtml,/C<\/p>$/);
});

test("overlapping refreshes both recover on download failure", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const id = followSite(store,rule,extractSite(page('<a href="/a">A</a>'),rule),"News");
  const refresh = new Refresher(store,{inspectSite: async () => { throw new Error("offline"); }});
  const sub = store.subscription(id)!;
  await Promise.all([refresh.refresh([sub]),refresh.refresh([sub])]);
  assert.equal(store.subscription(id)!.error,"offline");
});

test("indistinguishable siblings are omitted and labelled siblings survive reordering", () => {
  const all = {...rule,selector:""};
  const first = '<section class="same"><a href="/first">First</a></section>';
  const second = first.replaceAll("first","second");
  assert.equal(extractSite(first+second,all).areas.length,0);
  const named = first.replace("same","named");
  const selector = extractSite(named+second,all).areas[0].selector;
  assert.equal(extractSite(second+named,{...all,selector}).entries[0].link,rule.url+"first");
});

test("navigation and publisher boilerplate are excluded from automatic stories", () => {
  const html = '<script type="application/ld+json">{"@type":"Organization","url":"/"}</script>' +
    '<main><nav><ul><li><a href="?next">Next</a></li></ul></nav><article><a href="/s">News</a></article></main>';
  assert.deepEqual(extractSite(html,{...rule,selector:""}).entries.map(x => x.title),["News"]);
});

test("numeric IDs and external destinations survive JSON import", () => {
  const item = {id:42, external_url:"https://example.test/story", content_text:"Story"};
  const entry = extractSite(JSON.stringify({items:[item]}),{...rule,selector:""}).entries[0];
  assert.equal(entry.key,"json:42");
  assert.equal(entry.link,item.external_url);
});

test("monitor respects publisher charset", () => {
  const data = Buffer.from(page("Café"),"latin1");
  const result = extractSite(data,{...rule,monitor:true},"text/html; charset=windows-1252");
  assert.equal(result.entries[0].body,"Café");
});

test("website worker stops at its processing deadline", async () => {
  await assert.rejects(parseSitePage(Buffer.from(page("Test")), rule, "text/html", 1), /timed out/);
});

test("JSON Feed publication time determines archive status", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const feed = { ...rule, selector: "" };
  const published = "2020-01-01T12:00:00.000Z";
  const items = [{ id: "old", url: "/old", date_published: published },
    { id: "new", content_text: "New", date_published: "unknown" }];
  const id = followSite(store, feed, extractSite(JSON.stringify({ items }), feed), "News");
  const [recent, archived] = store.articles(id);
  assert.equal(archived.date, published);
  assert.equal(archived.isBackfill, true);
  assert.equal(recent.isBackfill, false);
});

test("following a repaired rule merges folders and leaves the original selector available", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const original = extractSite(page('<a href="/first">First</a>'), rule);
  const id = followSite(store, rule, original, "News");
  const fixed = { ...rule, selector: "#other" };
  const updated = extractSite('<main id="other"><a href="/next">Next</a></main>', fixed);
  repairSite(store, id, fixed, updated);
  assert.equal(followSite(store, fixed, updated, "Reading"), id);
  assert.deepEqual(store.subscription(id)?.folders, ["News", "Reading"]);
  assert.notEqual(followSite(store, rule, original, "News"), id);
  assert.equal(store.site(id)?.selector, "#other");
});

test("duplicate publisher IDs never select the wrong page area", () => {
  const html = page("One") + page("Two");
  assert.equal(extractSite(html, { ...rule, monitor: true }).entries.length, 0);
  assert.ok(extractSite(html, rule).areas.every(area => area.selector !== "#posts"));
});

test("sitemap index offers HTTP children without following them automatically", () => {
  const xml = "<sitemapindex><sitemap><loc>https://example.test/news.xml</loc></sitemap>" +
    "<sitemap><loc>file:///hidden</loc></sitemap></sitemapindex>";
  assert.deepEqual(extractSite(xml, { ...rule, selector: "" }).sitemaps, [rule.url + "news.xml"]);
});

test("equivalent home URLs restore a deleted repaired source and reading state", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const id = followSite(store, rule, extractSite(page('<a href="/a">A</a>'), rule), "News");
  const fixed = { ...rule, selector: "#other" };
  const updated = extractSite('<main id="other"><a href="/a">A</a></main>', fixed);
  repairSite(store, id, fixed, updated);
  const articleId = store.articles(id)[0].id;
  store.apply([{ kind: "read", value: true, at: Date.now(), id: "read", articleId }]);
  store.unsubscribe(id);
  const bare = { ...fixed, url: "https://example.test" };
  assert.equal(followSite(store, bare, updated, "News"), id);
  assert.equal(followSite(store, fixed, updated, "News"), id);
  assert.equal(store.article(articleId)?.isRead, true);
  assert.equal(store.subscriptions().length, 1);
});

test("redirect aliases share the repaired rule and preserve its refresh URL", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const alias = { ...rule, url: "http://example.test/" };
  const id = followSite(store, alias, extractSite(page('<a href="/a">A</a>'), rule), "News");
  const final = { ...rule, selector: "#new" };
  const result = extractSite('<main id="new"><a href="/a">A</a></main>', final);
  repairSite(store, id, { ...alias, selector: "#new" }, result);
  assert.equal(followSite(store, final, result, "Saved"), id);
  assert.equal(store.site(id)?.url, alias.url);
  assert.deepEqual(store.subscription(id)?.folders, ["News", "Saved"]);
  assert.equal(store.articles(id).length, 1);
});

test("linkless JSON stories retain safe links alongside plain text", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const feed = { ...rule, selector: "" };
  const item = { id: "abc", content_text: "Read more", content_html:
    '<a href="/story" onclick="bad()">A &amp; B</a><a href="javascript:bad()">Bad</a>' +
    '<a href="https://u:p@example.test/">Private</a><img src="https://pixel.test/">' };
  const id = followSite(store, feed, extractSite(JSON.stringify({ items: [item] }), feed), "News");
  const [article] = store.articles(id);
  assert.equal(article.link, "");
  assert.match(article.contentHtml, /Read more.*href="https:\/\/example.test\/story".*A &amp; B/);
  assert.doesNotMatch(article.contentHtml, /onclick|javascript|Private|pixel/);
});

test("following the destination replaces a broken redirect without losing history", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const result = extractSite(page('<a href="/a">A</a>'), rule);
  const id = followSite(store, { ...rule, url: "http://example.test/" }, result, "News");
  store.recordFetch(id, { error: "Offline" });
  assert.equal(followSite(store, rule, result, "Reading"), id);
  assert.equal(store.site(id)?.url, rule.url);
  assert.equal(store.subscription(id)?.htmlUrl, rule.url);
  assert.equal(store.articles(id).length, 1);
});

test("an exact source takes priority over an earlier redirect alias", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const html = page('<a href="/a">A</a>');
  const alias = { ...rule, url: "http://example.test/" };
  const first = followSite(store, alias, extractSite(html, alias), "Old");
  const result = extractSite(html, rule);
  const exact = followSite(store, rule, result, "News");
  saveSite(store, store.subscription(first)!, alias, result);
  assert.equal(followSite(store, rule, result, "Reading"), exact);
  assert.deepEqual(store.subscription(first)?.folders, ["Old"]);
});

test("separate alias histories can both be repaired and the exact deleted source restored", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const html = page('<a href="/a">A</a>');
  const alias = { ...rule, url: "http://example.test/" };
  const first = followSite(store, alias, extractSite(html, alias), "Old");
  const exact = followSite(store, rule, extractSite(html, rule), "News");
  const fixed = { ...rule, selector: "#new" };
  const result = extractSite(html.replace("posts", "new"), fixed);
  repairSite(store, exact, fixed, result);
  repairSite(store, first, { ...fixed, url: alias.url }, result);
  store.unsubscribe(exact);
  assert.equal(followSite(store, fixed, result, "Reading"), exact);
  assert.deepEqual(store.subscription(first)?.folders, ["Old"]);
});

test("a failed source can recover when its last destination redirects again", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const html = page('<a href="/a">A</a>');
  const id = followSite(store, { ...rule, url: "https://old.example/" }, extractSite(html, rule), "News");
  store.recordFetch(id, { error: "Offline" });
  const moved = extractSite(html, { ...rule, url: "https://new.example/" });
  assert.equal(followSite(store, rule, moved, "Reading"), id);
  assert.equal(store.site(id)?.url, rule.url);
  assert.equal(store.site(id)?.resolvedUrl, moved.resolvedUrl);
});

test("a cleared monitor reports one change, a missing area remains a failure", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const watch = { ...rule, monitor: true };
  const id = followSite(store, watch, extractSite(page("Open"), watch), "News");
  const refresh = (html: string) => saveSite(store, store.subscription(id)!, watch, extractSite(html, watch));
  refresh(page("  "));
  refresh(page(""));
  assert.equal(store.articles(id).length, 1);
  assert.equal(store.articles(id)[0].title, "Selected text was cleared");
  assert.throws(() => refresh("<main>Other</main>"), /No matching/);
  refresh(page("Open"));
  assert.equal(store.articles(id).length, 2);
});

test("thumbnail-first cards use the labelled story and skip pagination", () => {
  const html = '<main><article><a href="/image"><img></a><a href="/story">Story</a></article>' +
    '<ul><li><a rel="next" href="/2">Next</a></li></ul>' +
    '<ul class="pagination"><li><a href="/3">3</a></li></ul></main>';
  assert.deepEqual(extractSite(html, { ...rule, selector: "" }).entries.map(e => e.link), [rule.url + "story"]);
});

test("CDATA sitemap locations preserve query strings and exclude empty choices", () => {
  const auto = { ...rule, selector: "" };
  const loc = "<loc><![CDATA[https://example.test/a?x=1&y=2]]></loc>";
  const index = "<sitemapindex><sitemap>" + loc + "</sitemap><sitemap><loc/></sitemap></sitemapindex>";
  assert.deepEqual(extractSite(index, auto).sitemaps, [rule.url + "a?x=1&y=2"]);
  const xml = "<urlset><url>" + loc + "</url></urlset>";
  assert.deepEqual(extractSite(xml, auto).entries.map(e => e.link), [rule.url + "a?x=1&y=2"]);
});

test("selected areas retain next-episode links", () => {
  const serial = page('<a href="/2" rel="next">Episode 2</a>');
  assert.deepEqual(extractSite(serial, rule).entries.map(e => e.link), [rule.url + "2"]);
});

test("malformed mixed XML retains readable sitemap locations", () => {
  const xml = "<urlset><url><loc>/a?x=1&y=2</loc></url><url><loc><![CDATA[/b]]></loc></url></urlset>";
  const result = extractSite(xml, { ...rule, selector: "" });
  assert.equal(result.entries[0].link, rule.url + "a?x=1&y=2");
});

test("automatic discovery keeps serial headlines outside pagination", () => {
  const html = '<article><h2><a rel="next" href="/2">Episode 2</a></h2></article>';
  assert.deepEqual(extractSite(html, { ...rule, selector: "" }).entries.map(e => e.link), [rule.url + "2"]);
});
