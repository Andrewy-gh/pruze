import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { isAddressAllowed, isPublicAddress, outboundRequest } from "./outbound.js";

function response(statusCode: number, headers: Record<string, string>, ...chunks: Buffer[]) {
  return Object.assign(Readable.from(chunks), { statusCode, headers }) as unknown as IncomingMessage;
}

const publicResolve = async () => [{ address: "93.184.216.34", family: 4 }];

test("blocks loopback, private, and cloud metadata addresses by default", async () => {
  for (const ip of ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "168.63.129.16", "::1", "fd00::1"]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  assert.equal(isPublicAddress("93.184.216.34"), true);

  const signal = new AbortController().signal;
  await assert.rejects(
    outboundRequest("http://127.0.0.1/feed.xml", {
      signal,
      resolve: async () => [{ address: "127.0.0.1", family: 4 }],
      send: async () => assert.fail("should not dial loopback")
    }),
    { code: "unsafe_url" }
  );
});

test("ALLOWED_PRIVATE_HOSTS matches only requested host and still blocks cloud metadata", async () => {
  const allowlist = new Set(["rsshub.local", "192.168.1.50", "169.254.169.254"]);
  assert.equal(isAddressAllowed("rsshub.local", "192.168.1.50", allowlist), true);
  assert.equal(isAddressAllowed("192.168.1.50", "192.168.1.50", allowlist), true);
  // Unlisted hostname resolving to an allowlisted IP must NOT be authorized (prevents virtual-host SSRF).
  assert.equal(isAddressAllowed("other-vhost.local", "192.168.1.50", allowlist), false);
  // Cloud metadata must remain blocked even if listed.
  assert.equal(isAddressAllowed("169.254.169.254", "169.254.169.254", allowlist), false);
  assert.equal(isAddressAllowed("metadata", "168.63.129.16", allowlist), false);

  const res = await outboundRequest("http://rsshub.local:1200/feed", {
    signal: new AbortController().signal,
    allowNonStandardPort: true,
    allowPrivateHosts: ["rsshub.local"],
    resolve: async () => [{ address: "192.168.1.50", family: 4 }],
    send: async (_url, addr) => {
      assert.equal(addr, "192.168.1.50");
      return response(200, { "content-type": "application/xml" }, Buffer.from("<rss/>"));
    }
  });
  assert.equal(res.status, 200);
  assert.equal(res.bytes.toString("utf8"), "<rss/>");
});

test("re-checks redirects, decodes gzip within byte limits, and falls back across validated addresses", async () => {
  const signal = new AbortController().signal;
  await assert.rejects(
    outboundRequest("https://example.org/start", {
      signal,
      resolve: async (host) => (host === "example.org" ? publicResolve() : [{ address: "127.0.0.1", family: 4 }]),
      send: async () => response(302, { location: "http://internal.test/secret" })
    }),
    { code: "unsafe_url" }
  );

  // Gzip decoding + decompressed size cap
  const compressed = gzipSync(Buffer.from("<rss><channel><title>OK</title></channel></rss>"));
  const decoded = await outboundRequest("https://example.org/feed.xml", {
    signal,
    decodeCompression: true,
    resolve: publicResolve,
    send: async () => response(200, { "content-encoding": "gzip" }, compressed)
  });
  assert.match(decoded.bytes.toString("utf8"), /<title>OK<\/title>/);

  await assert.rejects(
    outboundRequest("https://example.org/bomb", {
      signal,
      maxBytes: 10,
      decodeCompression: true,
      resolve: publicResolve,
      send: async () => response(200, { "content-encoding": "gzip" }, gzipSync(Buffer.alloc(100, "a")))
    }),
    { code: "too_large" }
  );

  // Fallback to second validated address when first fails to connect
  const tried: string[] = [];
  const res = await outboundRequest("https://example.org/feed.xml", {
    signal,
    resolve: async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "93.184.216.35", family: 4 }
    ],
    send: async (_url, addr) => {
      tried.push(addr);
      if (addr === "93.184.216.34") throw new Error("ECONNREFUSED");
      return response(200, {}, Buffer.from("<rss/>"));
    }
  });
  assert.deepEqual(tried, ["93.184.216.34", "93.184.216.35"]);
  assert.equal(res.status, 200);
});

test("enforces abort deadline during DNS lookup and allows dual-stack hosts for onlyIpv4", async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25);
  try {
    await assert.rejects(
      outboundRequest("https://slow-dns.example.org/feed.xml", {
        signal: controller.signal,
        resolve: () => new Promise(() => {}),
        send: async () => assert.fail("should not dial")
      }),
      { code: "timeout" }
    );
  } finally {
    clearTimeout(timer);
  }

  // Stalled compressed response aborts cleanly instead of hanging on decoder
  const stalled = Object.assign(new Readable({ read() {} }), {
    statusCode: 200,
    headers: { "content-encoding": "gzip" }
  }) as unknown as IncomingMessage;
  const stallController = new AbortController();
  const stallTimer = setTimeout(() => stallController.abort(), 25);
  try {
    await assert.rejects(
      outboundRequest("https://stalled.example.org/feed.xml", {
        signal: stallController.signal,
        decodeCompression: true,
        resolve: publicResolve,
        send: async () => stalled
      }),
      { code: "timeout" }
    );
  } finally {
    clearTimeout(stallTimer);
  }

  const res = await outboundRequest("https://dual-stack.example.org/favicon.ico", {
    signal: new AbortController().signal,
    onlyIpv4: true,
    resolve: async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }
    ],
    send: async (_url, addr) => {
      assert.equal(addr, "93.184.216.34");
      return response(200, {}, Buffer.from([0, 0, 1, 0]));
    }
  });
  assert.equal(res.status, 200);

  // 304 Not Modified with gzip header and empty body must succeed without running gunzip
  const notMod = await outboundRequest("https://example.org/feed.xml", {
    signal: new AbortController().signal,
    decodeCompression: true,
    resolve: publicResolve,
    send: async () => response(304, { "content-encoding": "gzip", "content-length": "99999999" })
  });
  assert.equal(notMod.status, 304);
  assert.equal(notMod.bytes.length, 0);
});

test("connected addresses may wait for headers beyond the fallback timer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = await outboundRequest("https://example.org/feed", {
    signal: new AbortController().signal,
    resolve: async () => [{ address: "93.184.216.34", family: 4 }, { address: "93.184.216.35", family: 4 }],
    send: async (_url, address, _headers, signal, connected) => {
      assert.equal(address, "93.184.216.34");
      connected!();
      t.mock.timers.tick(5000);
      assert.equal(signal.aborted, false);
      return response(200, {}, Buffer.from("feed"));
    }
  });
  assert.equal(result.bytes.toString(), "feed");
});
