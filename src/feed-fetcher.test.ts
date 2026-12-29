import assert from "node:assert/strict";
import { createServer } from "node:http";
import { EventEmitter, once } from "node:events";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { discoverFeeds, Refresher } from "./feed-fetcher.js";
import { isPublicIp, pinnedFetch, UnsafeUrlError } from "./outbound.js";
import { Store } from "./store.js";

const xml = "<rss><channel><title>Example</title><item><guid>one</guid><title>One</title></item></channel></rss>";
const lastModified = "Mon, 01 Jun 2026 12:00:00 GMT";

function deferred() {
  let resolve = (): void => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(t: TestContext, options: NonNullable<ConstructorParameters<typeof Refresher>[1]>) {
  const store = new Store(":memory:");
  const waits: number[] = [];
  const refresher = new Refresher(store, {
    delay: async (ms) => { waits.push(ms); },
    random: () => 0.75,
    ...options
  });
  t.after(() => store.close());
  const follow = (id: string, xmlUrl = `https://example.test/${id}`) =>
    store.subscribe([{ id, title: id, folder: "Test", xmlUrl, htmlUrl: "" }]);
  const subscription = (id: string) => {
    const result = store.subscription(id);
    assert.ok(result);
    return result;
  };
  return { store, refresher, waits, follow, subscription };
}

test("network and HTTP 408 failures back off before a successful conditional feed refresh", async (t) => {
  const headers: Headers[] = [];
  let cancelled = 0;
  const { store, refresher, waits, follow, subscription } = setup(t, {
    fetch: async (_url, init) => {
      headers.push(new Headers(init?.headers));
      if (headers.length === 1) throw new TypeError("fetch failed");
      if (headers.length === 2) {
        return new Response(new ReadableStream({ cancel: () => { cancelled++; } }), { status: 408 });
      }
      return new Response(xml, { headers: { etag: '"new"', "last-modified": lastModified } });
    }
  });
  follow("feed");
  store.recordFetch("feed", { etag: '"old"', lastModified, error: "Previous failure" });

  await refresher.refresh([subscription("feed")]);
  assert.equal(headers.length, 3);
  for (const header of headers) {
    assert.equal(header.get("if-none-match"), '"old"');
    assert.equal(header.get("if-modified-since"), lastModified);
  }
  assert.deepEqual(waits, [625, 1250]);
  assert.equal(cancelled, 1);
  assert.equal(subscription("feed").error, "");
  assert.equal(subscription("feed").etag, '"new"');
  assert.equal(subscription("feed").lastModified, lastModified);
  assert.equal(store.articles("feed").length, 1);
});

test("a timeout while reading the response body retries and 304 clears errors without replacing validators", async (t) => {
  let attempts = 0;
  const { store, refresher, waits, follow, subscription } = setup(t, {
    fetch: async () => {
      attempts++;
      if (attempts === 1) {
        return new Response(new ReadableStream({
          start: (controller) => controller.error(new DOMException("Timed out", "TimeoutError"))
        }));
      }
      return new Response(null, { status: 304 });
    }
  });
  follow("feed");
  store.recordFetch("feed", { etag: '"old"', lastModified, error: "Previous failure" });
  await refresher.refresh([subscription("feed")]);

  assert.equal(attempts, 2);
  assert.deepEqual(waits, [625]);
  assert.equal(subscription("feed").error, "");
  assert.equal(subscription("feed").etag, '"old"');
  assert.equal(subscription("feed").lastModified, lastModified);
});

test("three failed requests record an error only after the last attempt", async (t) => {
  let attempts = 0;
  const errorsDuringRetry: string[] = [];
  const { refresher, follow, subscription } = setup(t, {
    fetch: async () => {
      attempts++;
      return new Response("Unavailable", { status: 503 });
    },
    delay: async () => { errorsDuringRetry.push(subscription("feed").error); }
  });
  follow("feed");
  await refresher.refreshAll();

  assert.equal(attempts, 3);
  assert.deepEqual(errorsDuringRetry, ["", ""]);
  assert.match(subscription("feed").error, /HTTP 503/);
  assert.ok(subscription("feed").fetchedAt > 0);
});

test("404, non-feed responses, and invalid addresses fail once while other feeds succeed", async (t) => {
  const paths: string[] = [];
  const { refresher, waits, follow, subscription } = setup(t, {
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      if (path === "/missing") return new Response("Missing", { status: 404 });
      if (path === "/page") return new Response("<html></html>");
      return new Response(xml);
    }
  });
  follow("invalid", "http://[");
  follow("unsupported", "file:///feed");
  follow("credentials", "https://user:password@example.test/feed");
  follow("missing");
  follow("page");
  follow("feed");
  await refresher.refreshAll();

  assert.deepEqual(paths.sort(), ["/feed", "/missing", "/page"]);
  assert.deepEqual(waits, []);
  assert.match(subscription("invalid").error, /Invalid URL/);
  assert.match(subscription("unsupported").error, /Only HTTP and HTTPS/);
  assert.match(subscription("credentials").error, /cannot contain credentials/);
  assert.match(subscription("missing").error, /HTTP 404/);
  assert.match(subscription("page").error, /no longer returns a feed/);
  assert.equal(subscription("feed").error, "");
  assert.ok(subscription("feed").fetchedAt > 0);
});

test("Retry-After accepts seconds and HTTP dates and defers advice above the cap", async (t) => {
  const now = Date.parse(lastModified);
  const cases = [
    { header: "3", wait: 3000 },
    { header: new Date(now + 5000).toUTCString(), wait: 5000 },
    { header: "10", wait: 10_000 },
    { header: "11", wait: null },
    { header: new Date(now + 11_000).toUTCString(), wait: null }
  ];
  for (const { header, wait } of cases) {
    await t.test(header, async (subtest) => {
      let attempts = 0;
      const { refresher, waits, follow, subscription } = setup(subtest, {
        now: () => now,
        fetch: async () => ++attempts === 1
          ? new Response(null, { status: 429, headers: { "retry-after": header } })
          : new Response(xml)
      });
      follow("feed");
      await refresher.refreshAll();

      assert.equal(attempts, wait === null ? 1 : 2);
      assert.deepEqual(waits, wait === null ? [] : [wait]);
      assert.equal(subscription("feed").error, wait === null ? "The site answered with HTTP 429." : "");
    });
  }
});

test("two requests per host and twelve total, with requests to other hosts skipping the blocked queue", async (t) => {
  const gate = deferred();
  const hosts: string[] = [];
  const { refresher, follow, store } = setup(t, {
    fetch: async (url) => {
      hosts.push(new URL(String(url)).host);
      await gate.promise;
      return new Response(xml);
    }
  });
  for (let i = 0; i < 14; i++) follow(`shared-${i}`);
  const shared = refresher.refresh(store.subscriptions());
  for (let i = 0; i < 12; i++) follow(`other-${i}`, `https://other-${i}.test/feed`);
  const others = refresher.refresh(store.subscriptions().filter(({ id }) => id.startsWith("other-")));
  const started = [...hosts];
  gate.resolve();
  await Promise.all([shared, others]);

  assert.equal(started.length, 12);
  assert.equal(started.filter((host) => host === "example.test").length, 2);
  assert.equal(hosts.filter((host) => host === "example.test").length, 14);
  assert.equal(hosts.length, 26);
});

test("retry delays release request slots and refreshAll joins and rechecks for added feeds", async (t) => {
  const waiting = deferred();
  const gate = deferred();
  const paths: string[] = [];
  const { refresher, follow, subscription } = setup(t, {
    concurrency: 1,
    perHostConcurrency: 1,
    delay: async () => {
      waiting.resolve();
      await gate.promise;
    },
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      return paths.length === 1 ? new Response(null, { status: 500 }) : new Response(xml);
    }
  });
  follow("retry");
  const refresh = refresher.refreshAll();
  await waiting.promise;
  follow("manual");
  follow("late");
  const joined = refresher.refreshAll();
  const manual = refresher.refresh([subscription("manual")]);
  await setImmediate();
  const duringDelay = [...paths];
  gate.resolve();
  await Promise.all([refresh, joined, manual]);

  assert.equal(joined, refresh);
  assert.deepEqual(duringDelay, ["/retry", "/manual"]);
  assert.deepEqual(paths, ["/retry", "/manual", "/retry", "/late"]);
  assert.equal(refresher.isRefreshing, false);
});

test("interactive discovery reports a temporary HTTP failure after one request", async (t) => {
  let requests = 0;
  const site = createServer((_req, res) => {
    requests++;
    res.writeHead(503, { "retry-after": "30" }).end("Unavailable");
  }).listen(0, "127.0.0.1");
  t.after(() => { site.close(); });
  await once(site, "listening");
  const address = site.address();
  assert.ok(address && typeof address !== "string");

  await assert.rejects(discoverFeeds(`http://127.0.0.1:${address.port}`, { allowPrivateNetworks: true }), /HTTP 503/);
  assert.equal(requests, 1);
});

test("a retry fetches only the named feeds, however recently they failed, and counts as refreshing", async (t) => {
  const asked: string[] = [];
  const { store, refresher, follow, subscription } = setup(t, {
    fetch: async (url) => {
      asked.push(new URL(String(url)).pathname);
      return new Response(xml);
    }
  });
  for (const id of ["broken", "other"]) {
    follow(id);
    store.recordFetch(id, { error: "Down" });
  }

  refresher.retryInBackground(["broken", "broken", "unknown"]);
  assert.equal(refresher.isRefreshing, true);
  while (refresher.isRefreshing) await setImmediate();
  assert.deepEqual(asked, ["/broken"]);
  assert.equal(subscription("broken").error, "");
  assert.ok(subscription("broken").updatedAt > 0);
  assert.equal(subscription("other").error, "Down");
});

test("a playlist followed by its web page is fetched from the feed YouTube publishes for it", async (t) => {
  const asked: string[] = [];
  const { refresher, follow, subscription } = setup(t, {
    fetch: async (url) => {
      asked.push(String(url));
      return new Response(xml);
    }
  });
  follow("playlist", "https://www.youtube.com/playlist?list=PL123");
  await refresher.refresh([subscription("playlist")]);
  assert.deepEqual(asked, ["https://www.youtube.com/feeds/videos.xml?playlist_id=PL123"]);
  assert.equal(subscription("playlist").error, "");
});

test("feed discovery and refresh block private/loopback addresses and URL credentials by default", async (t) => {
  let requests = 0;
  const site = createServer((_req, res) => {
    requests++;
    res.end(xml);
  }).listen(0, "127.0.0.1");
  t.after(() => { site.close(); });
  await once(site, "listening");
  const address = site.address();
  assert.ok(address && typeof address !== "string");
  const localUrl = `http://127.0.0.1:${address.port}/feed.xml`;

  await assert.rejects(discoverFeeds(localUrl), /Private or local network addresses are blocked/);
  await assert.rejects(discoverFeeds("https://user:pass@example.test/feed.xml"), /cannot contain credentials/);

  const store = new Store(":memory:");
  t.after(() => store.close());
  store.subscribe([{ id: "local", title: "Local", folder: "Test", xmlUrl: localUrl, htmlUrl: "" }]);
  const refresher = new Refresher(store, { delay: async () => { throw new Error("should not retry"); } });
  await refresher.refresh([store.subscription("local")!]);
  assert.match(store.subscription("local")!.error, /Private or local network addresses are blocked/);
  assert.equal(requests, 0);
});

test("outbound IP policy blocks loopback, private, link-local, metadata, and Azure WireServer addresses", () => {
  assert.equal(isPublicIp("93.184.216.34"), true);
  assert.equal(isPublicIp("2606:2800:220:1:248:1893:25c8:1946"), true);
  for (const blocked of ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "168.63.129.16", "::1", "fc00::1", "::ffff:127.0.0.1"]) {
    assert.equal(isPublicIp(blocked), false, `Expected ${blocked} to be blocked`);
  }
});

test("pinnedFetch blocks redirects to private addresses after an allowed first hop", async () => {
  const hops: string[] = [];
  await assert.rejects(
    pinnedFetch("http://public.example/start", {
      signal: AbortSignal.timeout(5000),
      resolve: async (host) =>
        host === "public.example"
          ? [{ address: "93.184.216.34", family: 4 }]
          : [{ address: "127.0.0.1", family: 4 }],
      send: async (url) => {
        hops.push(url.href);
        const res = new EventEmitter() as any;
        res.statusCode = 302;
        res.headers = { location: "http://internal.example/secret" };
        res.destroy = () => {};
        return res;
      }
    }),
    UnsafeUrlError
  );
  assert.deepEqual(hops, ["http://public.example/start"]);
});

test("pinnedFetch enforces abort signal during stalled DNS lookup and rejects HTTP upgrades", async (t) => {
  const controller = new AbortController();
  const lookupPromise = pinnedFetch("http://slow-dns.example/feed.xml", {
    signal: controller.signal,
    resolve: () => new Promise(() => {})
  });
  controller.abort(new DOMException("Timed out", "TimeoutError"));
  await assert.rejects(lookupPromise, { name: "TimeoutError" });

  const upgradeServer = createServer().listen(0, "127.0.0.1");
  upgradeServer.on("request", (_req, res) => {
    res.socket?.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    res.socket?.end();
  });
  t.after(() => { upgradeServer.close(); });
  await once(upgradeServer, "listening");
  const address = upgradeServer.address();
  assert.ok(address && typeof address !== "string");

  await assert.rejects(
    pinnedFetch(`http://127.0.0.1:${address.port}/feed.xml`, {
      signal: AbortSignal.timeout(5000),
      allowPrivateNetworks: true
    }),
    /upgrades|closed/i
  );
});

test("pinnedFetch passes all validated addresses to connection fallback", async () => {
  let receivedAddresses: Array<{ address: string; family: number }> = [];
  const res = await pinnedFetch("http://dual.example/feed.xml", {
    signal: AbortSignal.timeout(5000),
    resolve: async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }
    ],
    send: async (_url, addresses) => {
      receivedAddresses = addresses;
      const incoming = new EventEmitter() as any;
      incoming.statusCode = 304;
      incoming.headers = {};
      incoming.destroy = () => {};
      return incoming;
    }
  });
  assert.equal(res.status, 304);
  assert.deepEqual(receivedAddresses, [
    { address: "93.184.216.34", family: 4 },
    { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }
  ]);
});

test("feed downloads reject oversized responses without retrying", async (t) => {
  let attempts = 0;
  const { refresher, waits, follow, subscription } = setup(t, {
    maxBytes: 64,
    fetch: async (url) => {
      attempts++;
      if (String(url).endsWith("/header")) {
        return new Response("x".repeat(100), { headers: { "content-length": "100" } });
      }
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(40));
          controller.enqueue(new Uint8Array(40));
          controller.close();
        }
      });
      return new Response(stream);
    }
  });
  follow("header", "https://example.test/header");
  follow("stream", "https://example.test/stream");

  await refresher.refresh([subscription("header"), subscription("stream")]);
  assert.equal(attempts, 2);
  assert.deepEqual(waits, []);
  assert.match(subscription("header").error, /too large/i);
  assert.match(subscription("stream").error, /too large/i);
});
