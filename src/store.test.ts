import { once } from "node:events";
import { ExtractionError } from "./full-text.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { parseActions } from "./actions.js";
import { createAppServer } from "./app-server.js";
import { discoverFeeds, Refresher } from "./feed-fetcher.js";
import { normalizeArticles, parseSubscriptions, renderOpml } from "./feed-model.js";
import { Store } from "./store.js";
import type { StoredSubscription, SyncAction } from "./types.js";

const subscribedAt = Date.parse("2026-05-15T00:00:00Z");

function item(guid: string, date: string, title = guid): string {
  return `<item><guid>${guid}</guid><title>${title}</title><link>https://example.com/${guid}</link>
    <description>&lt;p&gt;Body of ${guid}&lt;/p&gt;</description>${date ? `<pubDate>${date}</pubDate>` : ""}</item>`;
}

function feed(...items: string[]): string {
  return `<rss><channel><title>Example</title><link>https://example.com</link>${items.join("")}</channel></rss>`;
}

function setup(): { store: Store; subscription: StoredSubscription; save: (xml: string) => void } {
  const store = new Store(":memory:");
  store.subscribe(
    [{ id: "sub_1", title: "Example", folder: "Tech", xmlUrl: "https://example.com/feed", htmlUrl: "" }],
    subscribedAt
  );
  const subscription = store.subscription("sub_1")!;
  return {
    store,
    subscription,
    save: (xml) => store.saveArticles(subscription, normalizeArticles(xml, subscription))
  };
}

const before = "Wed, 01 Apr 2026 12:00:00 GMT";
const after = "Mon, 01 Jun 2026 12:00:00 GMT";

test("articles published before subscribing are backfill", () => {
  const { store, save } = setup();
  save(feed(item("old", before), item("new", after), item("undated", "")));
  const backfill = Object.fromEntries(store.articles("sub_1").map((a) => [a.title, a.isBackfill]));
  assert.deepEqual(backfill, { old: true, new: false, undated: true });

  save(feed(item("undated-later", "")));
  assert.equal(store.articles("sub_1").find((a) => a.title === "undated-later")?.isBackfill, false);
});

test("sync sends a starting set, then only changes", () => {
  const { store, save } = setup();
  save(feed(item("a", after), item("b", after)));
  const first = store.sync("", 0);
  assert.equal(first.reset, true);
  assert.equal(first.articles.length, 2);

  save(feed(item("a", after), item("b", after)));
  assert.equal(store.sync(first.epoch, first.cursor).articles.length, 0);

  save(feed(item("a", after, "a, corrected")));
  const second = store.sync(first.epoch, first.cursor);
  assert.equal(second.reset, false);
  assert.deepEqual(second.articles.map((a) => a.title), ["a, corrected"]);

  assert.equal(store.sync("another database", second.cursor).reset, true);
});

test("startup repairs stored YouTube player URLs once and syncs only the repaired articles", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pruze-thumbnails-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "test.db");
  const original = new Store(path);
  const images = [
    "https://www.youtube.com/v/DemoClip001?version=3",
    "http://youtube.com/v/DemoClip000",
    "https://www.youtube.com/v/too-short",
    "https://youtube.com/v/DemoClip001/extra",
    "https://example.com/v/DemoClip001",
    "https://youtube.com.example.com/v/DemoClip001",
    "https://www.youtube.com/watch?v=DemoClip001",
    "https://i.ytimg.com/vi/DemoClip001/default.jpg"
  ];
  const beforeRepair = (() => {
    try {
      original.subscribe([
        { id: "sub_1", title: "Example", folder: "Tech", xmlUrl: "https://example.com/feed", htmlUrl: "" }
      ], subscribedAt);
      const subscription = original.subscription("sub_1");
      assert.ok(subscription);
      const articles = normalizeArticles(feed(...images.map((_, index) => item(String(index), after))), subscription);
      original.saveArticles(subscription, articles.map((article, index) => ({ ...article, image: images[index] })));
      return original.sync("", 0);
    } finally {
      original.close();
    }
  })();

  const repaired = new Store(path);
  let repairedCursor: number;
  try {
    const delta = repaired.sync(beforeRepair.epoch, beforeRepair.cursor);
    assert.equal(delta.reset, false);
    assert.equal(delta.cursor, beforeRepair.cursor + 1);
    assert.deepEqual(Object.fromEntries(delta.articles.map(({ title, image }) => [title, image])), {
      0: "https://i.ytimg.com/vi/DemoClip001/hqdefault.jpg",
      1: "https://i.ytimg.com/vi/DemoClip000/hqdefault.jpg"
    });
    assert.deepEqual(
      repaired.sync("", 0).articles.filter((a) => Number(a.title) >= 2)
        .sort((a, b) => Number(a.title) - Number(b.title)).map(({ image }) => image),
      images.slice(2)
    );
    repairedCursor = delta.cursor;
  } finally {
    repaired.close();
  }

  const reopened = new Store(path);
  try {
    const delta = reopened.sync(beforeRepair.epoch, repairedCursor);
    assert.equal(delta.reset, false);
    assert.equal(delta.cursor, repairedCursor);
    assert.deepEqual(delta.articles, []);
  } finally {
    reopened.close();
  }
});

test("reset sync prioritizes recent unread and kept articles over the starting set limit", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const now = Date.now();
  const daysAgo = (days: number): number => now - days * 24 * 60 * 60 * 1000;
  const date = (days: number): string => new Date(daysAgo(days)).toISOString();
  const addSubscription = (id: string, age: number): StoredSubscription => {
    store.subscribe([{ id, title: id, folder: "Tech", xmlUrl: `https://example.com/${id}`, htmlUrl: "" }], daysAgo(age));
    const subscription = store.subscription(id);
    assert.ok(subscription);
    return subscription;
  };

  const followed = addSubscription("followed", 40);
  const backfill = addSubscription("backfill", 20);
  const unfollowed = addSubscription("unfollowed", 40);
  const [recent, expired, returned] = normalizeArticles(
    feed(item("recent", date(29)), item("expired", date(31)), item("old, returned to unread", date(31))), followed
  );
  const newer = Array.from({ length: 3001 }, (_, index) => ({
    ...recent,
    id: `newer-${index}`,
    sourceIdValue: `newer-${index}`,
    timestamp: daysAgo(1) - index
  }));
  store.saveArticles(followed, [recent, expired, returned, ...newer]);

  const [reread, unsaved, cleared, untouched] = normalizeArticles(feed(
    item("returned to unread", date(25)), item("previously saved", date(25)),
    item("cleared", date(25)), item("untouched", date(25))
  ), backfill);
  store.saveArticles(backfill, [reread, unsaved, cleared, untouched]);
  const [saved, noted, highlighted, boarded, plain] = normalizeArticles(feed(
    item("saved", date(35)), item("noted", date(35)), item("highlighted", date(35)), item("boarded", date(35)),
    item("plain unfollowed", date(1))
  ), unfollowed);
  store.saveArticles(unfollowed, [saved, noted, highlighted, boarded, plain]);
  store.unsubscribe(unfollowed.id);
  store.apply([
    ...newer.map(({ id }): SyncAction => ({ id: `read-${id}`, at: now, kind: "read", articleId: id, value: true })),
    { id: "returned", at: now, kind: "read", articleId: reread.id, value: false },
    { id: "old-returned", at: now, kind: "read", articleId: returned.id, value: false },
    { id: "unsaved", at: now, kind: "saved", articleId: unsaved.id, value: false },
    { id: "cleared", at: now, kind: "readCleared", articleId: cleared.id },
    { id: "saved", at: now, kind: "saved", articleId: saved.id, value: true },
    { id: "noted", at: now, kind: "note", articleId: noted.id, text: "Keep this" },
    { id: "highlighted", at: now, kind: "highlights", articleId: highlighted.id, phrases: ["Keep this too"] },
    { id: "board", at: now, kind: "board", boardId: "b1", title: "Ideas" },
    { id: "boarded", at: now, kind: "boardItem", boardId: "b1", articleId: boarded.id, value: true },
    { id: "board-note", at: now, kind: "note", articleId: boarded.id, text: "Already on a board" }
  ]);

  const requiredIds = [recent, returned, reread, unsaved, saved, noted, highlighted, boarded].map(({ id }) => id);
  const resetIds = (): string[] => store.sync("", 0).articles.map(({ id }) => id).sort();
  assert.deepEqual(resetIds(), [...requiredIds, ...newer.slice(0, 3000 - requiredIds.length).map(({ id }) => id)].sort());

  store.apply(newer.map(({ id }) => ({
    id: `unread-${id}`, at: now, kind: "read", articleId: id, value: false
  })));
  assert.deepEqual(resetIds(), [...requiredIds, ...newer.map(({ id }) => id)].sort());
});

test("the latest action wins per field, whatever order actions arrive in", () => {
  const { store, save } = setup();
  save(feed(item("a", after)));
  const { id: articleId } = store.articles("sub_1")[0];
  const read = (id: string, at: number, value: boolean): SyncAction => ({ id, at, kind: "read", articleId, value });

  store.apply([read("2", 2000, false), { id: "s", at: 1500, kind: "saved", articleId, value: true }]);
  store.apply([read("1", 1000, true)]);
  store.apply([read("2", 2000, false)]);

  const article = store.article(articleId)!;
  assert.equal(article.isRead, false);
  assert.equal(article.isSaved, true);
  assert.equal(store.history().length, 2);
});

test("an action dated in the future cannot block later ones", () => {
  const { store, save } = setup();
  save(feed(item("a", after)));
  const { id: articleId } = store.articles("sub_1")[0];
  store.apply([{ id: "1", at: Date.now() + 1e9, kind: "read", articleId, value: true }]);
  store.apply([{ id: "2", at: Date.now() + 5, kind: "read", articleId, value: false }]);
  assert.equal(store.article(articleId)?.isRead, false);
});

test("boards and saved articles survive unsubscribing", () => {
  const { store, save } = setup();
  save(feed(item("saved", after), item("board", after), item("plain", after)));
  const id = (title: string): string => store.articles("sub_1").find((a) => a.title === title)!.id;
  store.apply([
    { id: "1", at: 1, kind: "saved", articleId: id("saved"), value: true },
    { id: "2", at: 2, kind: "board", boardId: "b1", title: "Ideas" },
    { id: "3", at: 3, kind: "boardItem", boardId: "b1", articleId: id("board"), value: true }
  ]);
  store.unsubscribe("sub_1");

  const kept = store.sync("", 0);
  assert.deepEqual(kept.articles.map((a) => a.title).sort(), ["board", "saved"]);
  assert.deepEqual(kept.articles.find((a) => a.title === "board")?.boardIds, ["b1"]);

  store.apply([{ id: "4", at: 4, kind: "boardDeleted", boardId: "b1" }]);
  assert.deepEqual(store.sync("", 0).articles.map((a) => a.title), ["saved"]);
});

test("highlights keep an article; favorites keep the latest list", () => {
  const { store, save } = setup();
  save(feed(item("a", after), item("b", after)));
  const articleId = store.articles("sub_1").find((a) => a.title === "a")!.id;
  store.apply([
    { id: "1", at: 1, kind: "highlights", articleId, phrases: ["A sentence"] },
    { id: "2", at: 5, kind: "favorites", phrases: ["feed:sub_1"] },
    { id: "3", at: 4, kind: "favorites", phrases: [] }
  ]);
  store.unsubscribeFolder("Tech");

  const synced = store.sync("", 0);
  assert.deepEqual(synced.articles.map((a) => a.highlights), [["A sentence"]]);
  assert.deepEqual(synced.favorites, ["feed:sub_1"]);
  assert.equal(synced.subscriptions.length, 0);
});

test("following a feed again sends its articles to devices that dropped them", () => {
  const { store, subscription, save } = setup();
  save(feed(item("a", after)));
  store.unsubscribe("sub_1");
  const { epoch, cursor } = store.sync("", 0);
  store.subscribe([subscription]);
  assert.equal(store.sync(epoch, cursor).articles.length, 1);
});

test("other devices hear about articles that are no longer kept", () => {
  const { store, save } = setup();
  save(feed(item("a", after)));
  const { id } = store.articles("sub_1")[0];
  store.apply([{ id: "1", at: 1000, kind: "saved", articleId: id, value: true }]);
  store.unsubscribe("sub_1");
  const { epoch, cursor, articles } = store.sync("", 0);
  assert.equal(articles.length, 1);
  store.apply([{ id: "2", at: 2000, kind: "saved", articleId: id, value: false }]);
  assert.deepEqual(store.sync(epoch, cursor).articles.map((a) => a.isSaved), [false]);
  assert.equal(store.sync("", 0).articles.length, 0);
});

test("clearing a read value leaves the article as if never touched", () => {
  const { store, save } = setup();
  save(feed(item("a", before)));
  const { id } = store.articles("sub_1")[0];
  store.apply([
    { id: "1", at: 1000, kind: "read", articleId: id, value: true },
    { id: "2", at: 2000, kind: "readCleared", articleId: id }
  ]);
  store.apply([{ id: "3", at: 1500, kind: "read", articleId: id, value: true }]);
  const [article] = store.sync("", 0).articles;
  assert.deepEqual([article.isRead, article.readAt], [false, 0]);
});

test("renaming a folder keeps its favorite", () => {
  const { store } = setup();
  store.apply([
    { id: "1", at: 1000, kind: "favorites", phrases: ["folder:Tech", "feed:sub_1"] }
  ]);
  store.renameFolder("Tech", "Technology");
  const { favorites } = store.sync("", 0);
  assert.deepEqual(favorites, ["folder:Technology", "feed:sub_1"]);
});

test("the content version changes only with the article text", () => {
  const { store, save } = setup();
  const version = (): string => store.sync("", 0).articles[0].contentVersion;
  save(feed(item("a", after)));
  const first = version();
  save(feed(item("a", after, "New title")));
  assert.equal(version(), first);
  save(feed(item("a", after).replace("Body of", "Corrected body of")));
  assert.notEqual(version(), first);
});

test("an invalid action does not hold back the others", () => {
  const { actions, rejected } = parseActions({
    actions: [
      { id: "1", at: 1, kind: "note", articleId: "a" },
      { id: "2", at: 2, kind: "read", articleId: "a", value: true }
    ]
  });
  assert.deepEqual(actions.map((action) => action.id), ["2"]);
  assert.deepEqual(rejected.map(({ id }) => id), ["1"]);
  assert.throws(() => parseActions({}));
});

test("the last successful update survives a later failure and an older database", () => {
  const folder = mkdtempSync(join(tmpdir(), "pruze-"));
  const path = join(folder, "pruze.db");
  try {
    let store = new Store(path);
    store.subscribe(["a", "b"].map((id) => ({ id, title: id, folder: "Tech", xmlUrl: `https://example.com/${id}`, htmlUrl: "" })));
    store.recordFetch("a", {});
    const { updatedAt } = store.subscription("a")!;
    assert.ok(updatedAt > 0);
    store.recordFetch("a", { error: "Down" });
    store.recordFetch("b", {});
    assert.equal(store.sync("", 0).subscriptions[0].updatedAt, updatedAt);
    store.close();

    const old = new DatabaseSync(path);
    old.exec("ALTER TABLE subscriptions DROP COLUMN updated_at");
    old.close();
    store = new Store(path);
    assert.equal(store.subscription("a")!.updatedAt, 0);
    assert.equal(store.subscription("b")!.updatedAt, store.subscription("b")!.fetchedAt);
    store.close();
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("feeds followed during a refresh are fetched by it", async () => {
  let release = (): void => {};
  let started = (): void => {};
  const firstRequest = new Promise<void>((done) => (started = done));
  const site = createServer((req, res) => {
    const answer = (): void => void res.end(feed(item(req.url!, after)));
    if (req.url === "/slow") {
      release = answer;
      started();
    } else answer();
  }).listen(0, "127.0.0.1");
  await new Promise((done) => site.once("listening", done));
  const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const follow = (id: string): number =>
    store.subscribe([{ id, title: id, folder: "Tech", xmlUrl: `${base}/${id}`, htmlUrl: "" }]);
  const store = new Store(":memory:");
  const refresher = new Refresher(store, { fetch: (url, init) => fetch(url, init) });
  try {
    follow("slow");
    const refresh = refresher.refreshAll();
    await firstRequest;
    follow("late");
    refresher.refreshInBackground();
    release();
    await refresh;
    assert.equal(store.articles("late").length, 1);
    assert.equal(refresher.isRefreshing, false);
  } finally {
    site.close();
  }
});

test("a failing database is logged, not fatal", async (t) => {
  const { store } = setup();
  const log = t.mock.method(console, "error", () => {});
  store.close();
  new Refresher(store).refreshInBackground();
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(log.mock.callCount(), 1);
});

test("feed links resolve against the page a redirect ends on, with common paths as a fallback", async () => {
  const site = createServer((req, res) => {
    if (req.url === "/") res.writeHead(302, { location: "/blog/" }).end();
    else if (req.url === "/blog/") res.end('<link rel="alternate" type="application/rss+xml" href="feed.xml">');
    else if (req.url === "/broken") res.end('<link rel="alternate" type="application/rss+xml" href="/gone.xml">');
    else if (req.url === "/blog/feed.xml" || req.url === "/rss.xml") res.end(feed());
    else res.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await new Promise((done) => site.once("listening", done));
  const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const localFetch = (url: URL, init: { headers: Record<string, string>; signal: AbortSignal }) => fetch(url, init);
  try {
    assert.deepEqual((await discoverFeeds(base, localFetch)).map((found) => found.xmlUrl), [`${base}/blog/feed.xml`]);
    assert.deepEqual((await discoverFeeds(`${base}/broken`, localFetch)).map((found) => found.xmlUrl), [`${base}/rss.xml`]);
  } finally {
    site.close();
  }
});

test("the API requires the token, keeps files private and follows a feed end to end", async () => {
  const site = createServer((req, res) => {
    if (req.url === "/feed.xml") {
      if (req.headers["if-none-match"] === '"v1"') {
        res.writeHead(304).end();
        return;
      }
      res.writeHead(200, { etag: '"v1"' }).end(feed(item("live", new Date().toUTCString())));
    } else {
      res.end('<head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head>');
    }
  }).listen(0, "127.0.0.1");
  const localFetch = (url: URL, init: { headers: Record<string, string>; signal: AbortSignal }) => fetch(url, init);
  const store = new Store(":memory:");
  const app = createAppServer({
    store,
    refresher: new Refresher(store, { fetch: localFetch }),
    discover: (url) => discoverFeeds(url, localFetch),
    root: process.cwd(),
    token: "secret"
  }).listen(0, "127.0.0.1");
  await Promise.all([site, app].map((s) => new Promise((done) => (s.listening ? done(0) : s.once("listening", done)))));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const headers = { authorization: "Bearer secret", "content-type": "application/json" };
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const response = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, `${method} ${path} answered ${response.status}`);
    return response.json();
  };

  try {
    const icon = `${base}/api/subscriptions/local/favicon`;
    assert.equal((await fetch(icon)).status, 401);
    assert.equal((await fetch(icon, { headers })).status, 404);
    store.subscribe([{ id: "local", title: "Local", folder: "Tests", xmlUrl: siteUrl, htmlUrl: "" }]);
    assert.equal((await fetch(icon, { headers })).status, 204);
    store.unsubscribe("local");
    assert.equal((await fetch(`${base}/api/sync`)).status, 401);
    assert.equal((await fetch(`${base}/package.json`)).status, 404);
    assert.equal((await fetch(`${base}/..%2fpackage.json`)).status, 404);
    assert.equal((await fetch(`${base}/server.js`)).status, 404);
    assert.equal((await fetch(`${base}/store.js`)).status, 404);
    assert.equal((await fetch(`${base}/app.js.map`)).status, 404);
    assert.equal((await fetch(`${base}/app.js`)).status, 200);
    assert.equal((await fetch(`${base}/api-client.js`)).status, 200);
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.equal(home.headers.get("x-content-type-options"), "nosniff");
    assert.equal(home.headers.get("x-frame-options"), "DENY");
    assert.equal(home.headers.get("referrer-policy"), "no-referrer");
    assert.match(home.headers.get("content-security-policy") || "", /default-src 'self'/);
    const login = await fetch(`${base}/?token=secret`, { redirect: "manual" });
    const setCookie = login.headers.get("set-cookie")!;
    assert.doesNotMatch(setCookie, /;\s*Secure\b/i);
    const httpsLogin = await fetch(`${base}/?token=secret`, {
      redirect: "manual",
      headers: { "x-forwarded-proto": "https" }
    });
    assert.match(httpsLogin.headers.get("set-cookie")!, /;\s*Secure\b/);
    const cookie = setCookie.split(";")[0];
    const httpSync = await fetch(`${base}/api/sync`, { headers: { cookie } });
    assert.equal(httpSync.status, 200);
    assert.equal(httpSync.headers.get("set-cookie"), null);
    const httpsSync = await fetch(`${base}/api/sync`, {
      headers: { cookie, "x-forwarded-proto": "https" }
    });
    assert.equal(httpsSync.status, 200);
    assert.match(httpsSync.headers.get("set-cookie")!, /;\s*Secure\b/);
    const plain = await fetch(`${base}/api/actions`, {
      method: "POST",
      headers: { cookie, "content-type": "text/plain" },
      body: "{}"
    });
    assert.equal(plain.status, 415);

    const { feeds } = await call("GET", `/api/discover?url=${encodeURIComponent(siteUrl)}`);
    assert.deepEqual(feeds, [{ title: "Example", xmlUrl: `${siteUrl}/feed.xml`, htmlUrl: "https://example.com" }]);
    const { subscription } = await call("POST", "/api/subscriptions", { ...feeds[0], folder: "Tests" });
    await call("GET", `/api/articles?subscriptionId=${subscription.id}`);
    assert.equal(store.subscription(subscription.id)?.error, "");

    const sync = await call("GET", "/api/sync");
    assert.equal(sync.articles.length, 1);
    const { html } = await call("GET", `/api/articles/${sync.articles[0].id}/content`);
    assert.equal(html, "<p>Body of live</p>");

    const exported = await (await fetch(`${base}/api/opml`, { headers })).text();
    await call("DELETE", `/api/subscriptions/${subscription.id}`);
    assert.equal((await call("GET", "/api/sync")).subscriptions.length, 0);
    assert.deepEqual(await call("POST", "/api/opml", { opml: exported }), { added: 1, found: 1, skippedSynthetic: 0 });
  } finally {
    app.close();
    site.close();
  }
});

test("synthetic OPML restores all memberships on reimport and survives export", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const file = "fixtures/library.xml";
  const feeds = parseSubscriptions(readFileSync(file, "utf8"));
  assert.equal(feeds.length, 2);
  assert.equal(feeds.filter((feed) => feed.folders.length > 1).length, 1);
  assert.equal(feeds.flatMap((feed) => feed.folders).length, 3);
  assert.equal(feeds.filter((feed) => feed.folders.includes("Science")).length, 1);

  assert.equal(store.subscribe(feeds.map(({ folders, ...legacy }) => legacy), subscribedAt), 2);
  store.recordFetch(feeds[0].id, { etag: "cached" });
  assert.equal(store.subscribe(feeds), 0);
  assert.equal(store.subscribe(feeds), 0);
  const stored = store.subscriptions();
  assert.equal(stored[0].subscribedAt, subscribedAt);
  assert.equal(stored[0].etag, "cached");
  const exported = renderOpml(stored);
  assert.equal(exported.match(/xmlUrl=/g)?.length, 3);
  assert.deepEqual(parseSubscriptions(exported), feeds);
});

test("OPML export omits synthetic website/newsletter subscriptions and import skips synthetic hosts without dropping valid siblings", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  store.subscribe([
    { id: "sub_rss", title: "Real Feed", folder: "Tech", folders: ["Tech", "Must Read"], xmlUrl: "https://real.example.org/rss.xml", htmlUrl: "https://real.example.org" },
    { id: "sub_site", title: "Followed Site", folder: "News", xmlUrl: "https://generated.invalid/abc123", htmlUrl: "https://site.example.org" },
    { id: "sub_mail", title: "Newsletter", folder: "Newsletters", xmlUrl: "https://inbox.invalid/xyz789", htmlUrl: "" }
  ], subscribedAt);

  const exported = renderOpml(store.subscriptions());
  assert.match(exported, /real\.example\.org\/rss\.xml/);
  assert.doesNotMatch(exported, /generated\.invalid/);
  assert.doesNotMatch(exported, /inbox\.invalid/);
  assert.match(exported, /Omitted 2 non-RSS subscription/);

  const mixedOpml = `<?xml version="1.0" encoding="UTF-8"?><opml version="1.0"><body>
    <outline text="Tech">
      <outline type="rss" text="Real Feed" xmlUrl="https://real.example.org/rss.xml" htmlUrl="https://real.example.org"/>
      <outline type="rss" text="Broken Site" xmlUrl="https://generated.invalid/abc123" htmlUrl="https://site.example.org"/>
      <outline type="rss" text="Broken Mail" xmlUrl="https://inbox.invalid/xyz789" htmlUrl=""/>
    </outline>
    <outline text="Must Read">
      <outline type="rss" text="Real Feed" xmlUrl="https://real.example.org/rss.xml" htmlUrl="https://real.example.org"/>
    </outline>
  </body></opml>`;
  const fresh = new Store(":memory:");
  t.after(() => fresh.close());
  const parsed = parseSubscriptions(mixedOpml);
  assert.equal(parsed.length, 1);
  assert.deepEqual(parsed[0].folders, ["Tech", "Must Read"]);
  assert.equal(fresh.subscribe(parsed, subscribedAt), 1);
  assert.equal(fresh.subscriptions().length, 1);
});

test("migration preserves legacy state and a restart keeps edited memberships", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pruze-folders-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "test.db");
  const original = new Store(path);
  const [source] = parseSubscriptions('<outline text="Tech"><outline xmlUrl="https://example.com/rss"/></outline>');
  original.subscribe([source], subscribedAt);
  const subscription = original.subscription(source.id)!;
  const articles = normalizeArticles(feed(item("legacy", after)), subscription);
  original.saveArticles(subscription, articles);
  original.apply([{ id: "save", at: 1, kind: "saved", articleId: articles[0].id, value: true }]);
  const snapshot = original.sync("", 0);
  original.close();

  const legacy = new DatabaseSync(path);
  legacy.exec(`
    ALTER TABLE subscriptions ADD COLUMN folder TEXT NOT NULL DEFAULT 'Tech';
    DROP TABLE subscription_folders;
    ALTER TABLE subscriptions DROP COLUMN always_fetch_full_text;
    DROP TRIGGER invalidate_full_text;
    DROP TABLE full_text;
  `);
  legacy.close();
  const migrated = new Store(path);
  assert.deepEqual(migrated.sync("", 0), snapshot);
  migrated.subscribe([{ ...source, folders: ["News", "Tech"] }]);
  const delta = migrated.sync(snapshot.epoch, snapshot.cursor);
  assert.equal(delta.reset, false);
  assert.deepEqual(delta.articles, []);
  assert.deepEqual(delta.subscriptions[0].folders, ["Tech", "News"]);
  migrated.close();

  const reopened = new Store(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.subscription(source.id), { ...subscription, folders: ["Tech", "News"] });
  assert.equal(reopened.article(articles[0].id)?.isSaved, true);
});

test("folder edits merge collisions, promote the next folder and unfollow only the last", (t) => {
  const { store, subscription, save } = setup();
  t.after(() => store.close());
  const { id } = subscription;
  save(feed(item("kept", after)));
  const articleId = store.articles(id)[0].id;
  store.apply([
    { id: "save", at: 1, kind: "saved", articleId, value: true },
    { id: "pins", at: 2, kind: "favorites", phrases: ["folder:Tech", "folder:News"] }
  ]);
  store.updateSubscription(id, { folders: ["Tech", "Daily", "News"] });
  store.subscribe([{ ...subscription, id: "other", xmlUrl: "https://other.example/rss" }]);
  store.renameFolder("Tech", "News");
  assert.deepEqual(store.subscription(id)?.folders, ["News", "Daily"]);
  assert.deepEqual(store.sync("", 0).favorites, ["folder:News"]);
  store.unsubscribeFolder("News");
  assert.equal(store.subscription("other"), null);
  assert.equal(store.subscription(id)?.folder, "Daily");
  assert.deepEqual(store.sync("", 0).favorites, []);
  store.unsubscribeFolder("Daily");
  assert.deepEqual(store.subscriptions(), []);
  assert.equal(store.sync("", 0).articles[0].isSaved, true);
  store.subscribe([subscription]);
  assert.deepEqual(store.subscription(id)?.folders, ["Tech"]);
  assert.equal(store.article(articleId)?.isSaved, true);
});

test("global unread totals count shared feeds once and respect backfill and age", (t) => {
  const { store, subscription, save } = setup();
  t.after(() => store.close());
  store.updateSubscription(subscription.id, { folders: ["Tech", "News"] });
  save(feed(item("old", before), item("recent", after)));
  store.subscribe([{ ...subscription, id: "second", xmlUrl: "https://second.example/rss" }], subscribedAt);
  const second = store.subscription("second")!;
  store.saveArticles(second, normalizeArticles(feed(item("recent", after)), second));
  assert.deepEqual(store.unreadCounts(Date.parse(after)), { total: 2, folders: { Tech: 2, News: 1 } });
  const later = Date.parse(after) + 31 * 86400000;
  assert.equal(store.unreadCounts(later).total, 0);
  store.apply([{ id: "pin", at: 1, kind: "favorites", phrases: ["feed:sub_1"] }]);
  assert.deepEqual(store.unreadCounts(later), { total: 1, folders: { Tech: 1, News: 1 } });
  store.unsubscribe(subscription.id);
  assert.deepEqual(store.unreadCounts(Date.parse(after)), { total: 1, folders: { Tech: 1 } });
});

test("the API shares article actions across folders and accepts legacy and multi-folder edits", async (t) => {
  const store = new Store(":memory:");
  const refresher = new Refresher(store, { fetch: (url, init) => fetch(url, init) });
  t.mock.method(refresher, "refresh", async () => {});
  const app = createAppServer({ store, refresher, root: process.cwd() }).listen(0, "127.0.0.1");
  t.after(() => {
    app.close();
    store.close();
  });
  await new Promise((done) => app.once("listening", done));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api/`;
  async function call(path: string, method = "GET", body?: unknown, status = 200): Promise<any> {
    const response = await fetch(base + path, {
      method, body: JSON.stringify(body), headers: { "content-type": "application/json" }
    });
    assert.equal(response.status, status, path);
    return response.json();
  }

  const { subscription } = await call("subscriptions", "POST", {
    xmlUrl: "https://example.com/feed", folders: [" Tech ", "Daily", "Tech"]
  }, 201);
  assert.equal(subscription.folder, "Tech");
  assert.deepEqual(subscription.folders, ["Tech", "Daily"]);
  const path = `subscriptions/${subscription.id}`;
  const articles = normalizeArticles(feed(item("shared", new Date().toUTCString())), subscription);
  store.saveArticles(subscription, articles.map((article) => ({ ...article, timestamp: Date.now() })));
  const articleId = articles[0].id;
  const initial = await call("sync");
  assert.equal(initial.articles.length, 1);
  assert.deepEqual(initial.subscriptions[0].folders, ["Tech", "Daily"]);
  assert.equal(initial.subscriptions[0].folder, "Tech");
  assert.deepEqual(await call("unread-counts"), { total: 1, folders: { Tech: 1, Daily: 1 } });
  for (const value of [true, false]) {
    const at = value ? 1 : 2;
    await call("actions", "POST", { actions: [
      { id: `read-${at}`, at, kind: "read", articleId, value },
      { id: `save-${at}`, at, kind: "saved", articleId, value }
    ] });
    for (const name of ["Tech", "Daily"]) {
      const stream = await call(`articles?folder=${name}`);
      assert.equal(stream.articles.length, 1);
      const [article] = stream.articles;
      assert.equal(article.id, articleId);
      assert.deepEqual(article.folders, ["Tech", "Daily"]);
      assert.equal(article.isRead, value);
      assert.equal(article.isSaved, value);
    }
    const count = value ? 0 : 1;
    assert.deepEqual(await call("unread-counts"), { total: count, folders: { Tech: count, Daily: count } });
    const delta = await call(`sync?epoch=${initial.epoch}&cursor=${initial.cursor}`);
    assert.deepEqual(delta.articles.map((article: { id: string }) => article.id), [articleId]);
  }

  for (const folders of [[], ["Tech", " "], [1], "Tech", null]) {
    await call(path, "PATCH", { title: "Invalid", folders }, 400);
  }
  assert.deepEqual((await call("subscriptions")).subscriptions, [subscription]);
  await call(path, "PATCH", { folder: "News" });
  assert.deepEqual((await call("sync")).subscriptions[0].folders, ["News", "Daily"]);
  await call(path, "PATCH", { folders: ["Daily"] });
  assert.deepEqual((await call("articles?folder=News")).articles, []);
  assert.equal((await call("articles?folder=Daily")).articles[0].id, articleId);
  await call("subscriptions", "POST", { xmlUrl: subscription.xmlUrl, folder: "News" }, 201);
  assert.deepEqual((await call("sync")).subscriptions[0].folders, ["Daily", "News"]);
  await call(path, "DELETE");
  assert.deepEqual((await call("sync")).subscriptions, []);
  assert.deepEqual(await call("unread-counts"), { total: 0, folders: {} });
});

test("full text and preferences survive restart while excerpts and highlights stay independent", async t => {
  const directory = mkdtempSync(join(tmpdir(), "pruze-reader-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "db");
  const store = new Store(path);
  store.subscribe([{ id: "sub_1", title: "Example", folder: "Tech", xmlUrl: "https://example.com/feed", htmlUrl: "" }], subscribedAt);
  const subscription = store.subscription("sub_1")!;
  const articles = normalizeArticles(feed(item("story", after)), subscription);
  store.saveArticles(subscription, articles);
  const id = articles[0].id;
  store.apply([{ kind: "highlights", articleId: id, phrases: ["Body"], id: "h", at: 1 }]);
  const initial = store.sync("", 0);
  assert.equal(initial.subscriptions[0].alwaysFetchFullText, false);
  let calls = 0;
  const app = createAppServer({ store, refresher: new Refresher(store), root: process.cwd(), token: "test",
    extract: async link => {
      assert.equal(link, articles[0].link);
      if (++calls === 2) throw new ExtractionError("restricted");
      return "<p>Complete article</p>";
    }
  }).listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => app.close());
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api/`;
  const route = `articles/${id}/full-text`;
  function call(path: string, body?: object, method = body ? "POST" : "GET") {
    return fetch(base + path, { method, headers: { authorization: "Bearer test", "content-type": "application/json" },
      body: JSON.stringify(body) });
  }
  for (const method of ["GET", "POST"]) assert.equal((await fetch(base + route, { method })).status, 401);
  assert.equal((await call(route)).status, 404);
  assert.equal((await call(route, { force: 1 })).status, 400);
  const patch = (body: object) => call("subscriptions/sub_1", body, "PATCH");
  assert.equal((await patch({ alwaysFetchFullText: "false" })).status, 400);
  assert.equal((await patch({ alwaysFetchFullText: true })).status, 200);
  await patch({ title: "Renamed" });
  assert.equal((await (await call("subscriptions")).json()).subscriptions[0].alwaysFetchFullText, true);
  assert.equal(calls, 0);
  const cached = await (await call(route, {})).json();
  assert.equal(cached.html, "<p>Complete article</p>");
  assert.deepEqual(await (await call(route, {})).json(), cached);
  assert.equal(calls, 1);
  const failure = await call(route, { force: true });
  assert.equal(failure.status, 422);
  assert.equal((await failure.json()).code, "restricted");
  assert.deepEqual(await (await call(route)).json(), cached);
  const delta = store.sync(initial.epoch, initial.cursor);
  assert.equal(delta.subscriptions[0].alwaysFetchFullText, true);
  assert.equal(delta.articles[0].fullTextVersion, cached.version);
  assert.equal(delta.articles[0].contentVersion, initial.articles[0].contentVersion);
  assert.deepEqual(delta.articles[0].highlights, ["Body"]);
  assert.equal((await (await call(`articles/${id}/content`)).json()).html, articles[0].contentHtml);
  store.close();
  const reopened = new Store(path);
  assert.deepEqual(reopened.fullText(id), cached);
  assert.equal(reopened.subscription("sub_1")!.alwaysFetchFullText, true);
  reopened.saveArticles(subscription, [{ ...articles[0], link: "https://example.com/new" }]);
  assert.equal(reopened.fullText(id), null);
  assert.equal(reopened.recordExtraction(id, articles[0].link, { html: "stale" }), false);
  reopened.close();
});

test("migrates legacy website and mailbox meta entries into stored subscription kind and source_config", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pruze-kind-migration-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "legacy.db");

  const initial = new Store(path);
  const originalEpoch = initial.epoch;
  initial.subscribe(
    [
      { id: "sub_site", title: "Site", folder: "Web", xmlUrl: "https://generated.invalid/s1", htmlUrl: "https://site.example.org" },
      { id: "sub_mon", title: "Monitor", folder: "Web", xmlUrl: "https://generated.invalid/m1", htmlUrl: "https://mon.example.org" },
      { id: "sub_mail", title: "Mail", folder: "Newsletters", xmlUrl: "https://inbox.invalid/n1", htmlUrl: "" }
    ],
    subscribedAt
  );
  initial.saveArticles(initial.subscription("sub_site")!, [
    {
      id: "art_site_1",
      subscriptionId: "sub_site",
      feedUrl: "https://generated.invalid/s1",
      feedTitle: "Site",
      folder: "Web",
      sourceIdKind: "feed_guid",
      sourceIdValue: "g1",
      title: "Saved story",
      link: "https://site.example.org/1",
      author: "",
      summary: "Summary",
      contentHtml: "<p>Body</p>",
      image: "",
      date: after,
      timestamp: Date.parse(after),
      fetchedAt: after,
      isBackfill: false
    }
  ]);
  initial.apply([{ id: "act_read", at: 100, kind: "read", articleId: "art_site_1", value: true }]);
  initial.close();

  // Simulate pre-migration DB state: reset kind/source_config and populate legacy meta keys.
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE subscriptions SET kind = 'rss', source_config = ''");
  raw.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(
    "website:sub_site",
    JSON.stringify({ url: "https://site.example.org", selector: "#main", monitor: false, fingerprint: "", version: 1, failures: 0 })
  );
  raw.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(
    "website:sub_mon",
    JSON.stringify({ url: "https://mon.example.org", selector: "#price", monitor: true, fingerprint: "abc", version: 2, failures: 0 })
  );
  raw.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run("mailbox:sub_mail", "revoked");
  raw.close();

  const migrated = new Store(path);
  t.after(() => migrated.close());
  assert.equal(migrated.epoch, originalEpoch);
  assert.equal(migrated.subscription("sub_site")?.kind, "website");
  assert.equal(migrated.subscription("sub_mon")?.kind, "monitor");
  assert.equal(migrated.subscription("sub_mail")?.kind, "newsletter");
  assert.equal(migrated.site("sub_site")?.selector, "#main");
  assert.equal(migrated.site("sub_mon")?.monitor, true);
  assert.equal(migrated.mailbox("sub_mail"), "revoked");
  assert.equal(migrated.article("art_site_1")?.isRead, true);
  // Sync payload preserves existing mobile wire fields without breaking clients.
  const sync = migrated.sync(originalEpoch, 0);
  assert.equal(sync.subscriptions.length, 3);
  assert.ok("xmlUrl" in sync.subscriptions[0]);
});

test("issue retrieval requires explicit authenticated POST and leaves the RSS and full-text records alone", async t => {
  const { store, save } = setup();
  save(feed(item("issue", after)));
  assert.equal(store.sync("", 0).subscriptions[0].kind, "rss");
  const original = store.sync("", 0).articles[0];
  let calls = 0;
  const app = createAppServer({ store, refresher: new Refresher(store), root: process.cwd(), token: "test",
    extractIssue: async link => {
      assert.equal(link, original.link);
      calls++;
      if (calls > 1) throw new ExtractionError("empty");
      return { partial: false, sections: [{ title: "News", stories: [{
        title: "One", summary: "Text.", references: [], readingTime: "", link: "https://example.test/story", sponsored: false
      }] }] };
    }
  }).listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => { app.close(); store.close(); });
  const route = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api/articles/${original.id}/newsletter-issue`;
  const headers = { authorization: "Bearer test", "content-type": "application/json" };
  assert.equal((await fetch(route, { method: "POST" })).status, 401);
  assert.equal((await fetch(route, { headers })).status, 404);
  assert.equal((await fetch(route, { method: "POST", headers, body: '{"url":"https://other.test"}' })).status, 400);
  assert.equal(calls, 0);
  const post = () => fetch(route, { method: "POST", headers, body: "{}" });
  const issue = await (await post()).json();
  assert.equal(issue.link, original.link);
  assert.equal(issue.sections[0].stories[0].summary, "Text.");
  assert.equal((await post()).status, 422);
  assert.equal(store.fullText(original.id), null);
  assert.deepEqual(store.sync("", 0).articles, [original]);
});
