import { gzipSync } from "node:zlib";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import { download, extractFullText } from "./full-text.js";

const url = "https://example.org/story";
const signal = new AbortController().signal;
const resolve = async () => [{ address: "93.184.216.34", family: 4 }];
function response(statusCode: number, headers: Record<string, string>, ...chunks: Buffer[]) {
  return Object.assign(Readable.from(chunks), { statusCode, headers }) as unknown as IncomingMessage;
}

test("only public web origins can be dialed, including DNS and redirects", async () => {
  for (const link of ["file:///tmp/x", "ftp://example.org", "https://a:b@example.org", "http://127.1", "http://168.63.129.16",
    "http://0x7f000001", "http://169.254.169.254", "http://10.1.2.3", "http://192.168.1.1",
    "http://[::1]", "http://[::ffff:127.0.0.1]", "http://[fe80::1]", "http://[fd00::1]"]) {
    await assert.rejects(download(link, signal, async () => assert.fail(link)), { code: "unsafe_url" });
  }
  let calls = 0;
  await assert.rejects(download(url, signal, async (_, address) => {
    calls++;
    assert.equal(address, "93.184.216.34");
    return response(302, { location: "https://other.example.org/" });
  }, async host => host === "example.org" ? resolve() : [...await resolve(), { address: "172.16.0.1", family: 4 }]),
  { code: "unsafe_url" });
  assert.equal(calls, 1);
  await assert.rejects(download(url, signal, async () => response(301, { location: "/again" }), resolve),
    { code: "redirect_limit" });
});

test("limits upstream status, type, streamed size and elapsed time", async () => {
  const html = { "content-type": "text/html" };
  for (const [code, res] of [
    ["fetch_failed", response(200, { ...html, "content-encoding": "gzip" }, Buffer.from([31, 139]))],
    ["restricted", response(402, html)], ["non_html", response(200, { "content-type": "image/jpeg" })],
    ["too_large", response(200, { ...html, "content-length": "3000000" })],
    ["too_large", response(200, html, Buffer.alloc(2097152), Buffer.alloc(1))]
  ] as const) {
    await assert.rejects(download(url, signal, async () => res, resolve), { code });
    assert.ok(res.destroyed);
  }
  await assert.rejects(extractFullText(url, 10, async () => new Promise(() => {})), { code: "timeout" });
});

function extract(body: string) {
  return extractFullText(url, 30000, async () => ({ bytes: Buffer.from(body), url, type: "text/html" }));
}
const prose = "The reader should see this sentence, including its punctuation. ".repeat(10);
test("reader preserves text and links without publisher code, unsafe URLs or image requests", async () => {
  const result = await extract(`<nav>Menu</nav><article><p onclick="bad()"><strong>Hello</strong> ${prose}
    <a href="/next" style="color:red">Next</a><a href="jav&#x61;script:bad()">No</a>
    <img src="/track" width="1"><script>bad()</script><iframe src="/frame"></iframe></p></article>`);
  assert.match(result, /<strong>Hello<\/strong>/);
  assert.match(result, /href="https:\/\/example.org\/next"/);
  assert.doesNotMatch(result, /Menu|bad|script|onclick|style|iframe|img|track/);
  assert.ok(result.includes(prose.trim()));
});
test("empty pages and common subscription prompts fail gracefully", async () => {
  await assert.rejects(extract(`<article><p>${prose}</p><aside>Subscribe to continue reading</aside></article>`),
    { code: "restricted" });
  await assert.rejects(extract("<p>Missing</p>"), { code: "empty" });
  await assert.rejects(extract(`<article><p>${prose}Subscribe to continue reading</p></article>`), { code: "restricted" });
});

test("preserves publisher link bases and table alignment in articles discussing subscriptions", async () => {
  const html = await extract(`<base href="/journal/"><article><p>They said the event was for subscribers only. The prompt “Subscribe to continue reading” changed.
    <a href="next">Next</a> ${prose}</p>
    <table><tr><th rowspan="2">Label</th><td colspan="2">First</td></tr>
    <tr><td>Second</td><td>Third</td></tr><tr><th rowspan="0">Total</th><td>Sum</td></tr></table></article>`);
  assert.match(html, /href="https:\/\/example.org\/journal\/next"/);
  assert.match(html, /<th rowspan="0">Total/);
  assert.match(html, /<th rowspan="2">Label/);
  assert.match(html, /<td colspan="2">First/);
});

for (const [name, notice] of [
  ["sign-in form", "<form><h2>Sign in to continue reading</h2><input></form>"],
  ["notice with controls", "<aside><h2>Subscribe to continue reading</h2><button>Subscribe</button></aside>"],
  ["adjacent notice", "<aside>Subscribe to continue reading<button>Subscribe</button></aside>"]
]) {
  test("detects a visible " + name + " before cleanup", async () => {
    await assert.rejects(extract(`<article><p>${prose}</p></article>${notice}`), { code: "restricted" });
  });
}

test("ignores dormant and quoted notices in free articles", async () => {
  const html = await extract(`<article><p>${prose}</p>
    <aside hidden>Subscribe to continue reading</aside>
    <div style="display:none"><aside>Subscribe to continue reading</aside></div>
    <div aria-hidden="true"><p>Subscribers only</p></div>
    <blockquote><p>Sign in to continue reading</p></blockquote></article>`);
  assert.ok(html.includes(prose.trim()));
  assert.doesNotMatch(html, /Subscribe to continue|Subscribers only/);
});

test("normalizes table spans using HTML cell properties", async () => {
  const html = await extract(`<article><p>${prose}</p>
    <table><tr><th rowspan="02">Label</th><td colspan=" 2">First</td></tr>
    <tr><td>Second</td><td>Third</td></tr></table></article>`);
  assert.match(html, /<th rowspan="2">Label/);
  assert.match(html, /<td colspan="2">First/);
});

test("site previews decode gzip sitemap files and HTTP encoding within the byte cap", async () => {
  const xml = "<urlset><url><loc>https://example.org/story</loc></url></urlset>";
  const cases: Record<string, string>[] = [
    { "content-type": "application/gzip" },
    { "content-type": "application/xml", "content-encoding": "gzip" }
  ];
  for (const headers of cases) {
    const file = await download(url, signal, async () => response(200, headers, gzipSync(xml)), resolve, true);
    assert.equal(file.bytes.toString(), xml);
  }
  await assert.rejects(download(url, signal, async () =>
    response(200, { "content-type": "application/gzip" }, gzipSync(Buffer.alloc(2097153))), resolve, true),
    { code: "too_large" });
});

test("generic gzip sitemaps require a matching final path and valid compressed data", async () => {
  const headers = { "content-type": "application/octet-stream" };
  const xml = "<urlset/>";
  const file = url + ".xml.gz?version=2";
  const send = async () => response(200, headers, gzipSync(xml));
  const site = await download(file, signal, send, resolve, true);
  assert.equal(site.bytes.toString(), xml);
  await assert.rejects(download(file, signal, send, resolve), { code: "non_html" });
  await assert.rejects(download(url, signal, send, resolve, true), { code: "non_html" });
  await assert.rejects(download(file, signal, async () => response(200, headers, Buffer.from(xml)), resolve, true),
    { code: "fetch_failed" });
  await assert.rejects(download(file, signal, async () => response(200, headers, gzipSync(Buffer.alloc(2097153))), resolve, true),
    { code: "too_large" });
});
