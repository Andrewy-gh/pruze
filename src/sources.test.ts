import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";

test("web repair action previews the selected region and disappears on recovery", async t => {
  const { window } = new JSDOM(readFileSync("index.html","utf8"));
  const { document } = window;
  const items = [{id:"id",title:"News",url:"https://example.test",monitor:false}];
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
    Reflect.deleteProperty(globalThis,"document");
    Reflect.deleteProperty(globalThis,"Option");
    window.close();
  });
  Object.assign(globalThis,{document, Option:window.Option});
  globalThis.fetch = async (path, init) => {
    if (path === "/api/website/alerts") return Response.json(items);
    assert.equal(path,"/api/website");
    const rule = JSON.parse(String(init?.body));
    return Response.json({ title:"News",areas:[{sample:"Headlines",selector:"#new"}],
      entries:rule.selector === "#new" ? [{title:"Story",link:"https://example.test/a"}] : [] });
  };
  const { refreshAlerts } = await import("./sources.js");
  await refreshAlerts();
  await refreshAlerts();
  const buttons = () => [...document.querySelectorAll("button")].filter(b => b.textContent === "Repair News");
  assert.equal(buttons().length,1);
  buttons()[0].click();
  await new Promise(resolve => setImmediate(resolve));
  const dialog = document.querySelector("dialog")!;
  const select = dialog.querySelector("select")!;
  select.value = "#new";
  dialog.querySelectorAll("button")[1].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(dialog.textContent!,/Story.*Save repair/);
  items.length = 0;
  await refreshAlerts();
  assert.equal(buttons().length,0);
});
