import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";

test("a new web library offers OPML import and export", async (t) => {
  const dom = new JSDOM(readFileSync("index.html", "utf8"));
  const { document } = dom.window;
  Object.assign(dom.window, { matchMedia: () => ({ matches: false, addEventListener() {} }) });
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  const originalFetch = globalThis.fetch;
  Object.assign(globalThis, {
    document, window: dom.window, location: { reload: () => resolve() }
  });
  t.after(() => {
    globalThis.fetch = originalFetch;
    for (const key of ["document", "window", "location"]) Reflect.deleteProperty(globalThis, key);
    dom.window.close();
  });
  let imported = "";
  globalThis.fetch = async (url, options) => {
    if (url === "/api/website/alerts") return Response.json([]);
    if (url === "/api/subscriptions") return Response.json({ subscriptions: [] });
    if (url === "/api/opml" && options?.method === "POST") {
      imported = JSON.parse(String(options.body)).opml;
      return Response.json({ added: 2 });
    }
    return Response.json({ articles: [], errors: [] });
  };
  const { safeWebUrl } = await import("./app.js");
  assert.equal(safeWebUrl("https://example.com/post?a=1"), "https://example.com/post?a=1");
  assert.equal(safeWebUrl("http://example.com/img.png"), "http://example.com/img.png");
  assert.equal(safeWebUrl("javascript:alert(1)"), null);
  assert.equal(safeWebUrl("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(safeWebUrl("/relative/path"), null);
  assert.equal(safeWebUrl(""), null);
  await new Promise(done => setImmediate(done));
  assert.match(document.querySelector("#articlePanel")!.textContent, /Import an OPML/);
  assert.ok(document.querySelector('a[download][href="/api/opml"]'));
  const file = document.querySelector("#importFile")!;
  const xml = readFileSync("fixtures/library.xml", "utf8");
  Object.defineProperty(file, "files", { value: [new File([xml], "sample.xml")] });
  file.dispatchEvent(new dom.window.Event("change"));
  await promise;
  assert.equal(imported, xml);
});
