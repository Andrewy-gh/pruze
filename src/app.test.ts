import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";

test("a new web library offers OPML import and export", async (t) => {
  const dom = new JSDOM(readFileSync("index.html", "utf8"));
  const { document } = dom.window;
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
    if (url === "/api/subscriptions") return Response.json({ subscriptions: [] });
    if (url === "/api/opml" && options?.method === "POST") {
      imported = JSON.parse(String(options.body)).opml;
      return Response.json({ added: 2 });
    }
    return Response.json({ articles: [], errors: [] });
  };
  await import("./app.js");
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
