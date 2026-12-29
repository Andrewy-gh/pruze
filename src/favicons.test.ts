import assert from "node:assert/strict";
import test from "node:test";
import { Favicons, iconHost, publicAddress, readIcon } from "./favicons.js";

test("icons use only the site hostname and public socket addresses", () => {
  assert.equal(iconHost("http://Example.org/path?private=1"), "example.org");
  for (const url of ["file:///tmp", "https://user@example.org", "https://example.org:9443", "http://127.1", "http://[::1]", "invalid"]) {
    assert.equal(iconHost(url), null);
  }
  for (const ip of ["127.0.0.1", "169.254.169.254", "192.168.1.1", "172.31.1.1", "10.0.0.1", "100.64.1.1", "::1", "224.0.0.1"]) {
    assert.equal(publicAddress(ip), false);
  }
  assert.equal(publicAddress("93.184.216.34"), true);
});

test("icon body must be bounded and start with ICO or PNG", async () => {
  async function* chunks(...parts: Buffer[]) { yield* parts; }
  const icon = Buffer.from([0, 0, 1, 0]);
  assert.deepEqual(await readIcon(chunks(icon)), icon);
  assert.equal(await readIcon(chunks(icon, Buffer.alloc(128 * 1024))), null);
  assert.equal(await readIcon(chunks(Buffer.from("<html>"))), null);
});

test("256 requests share 192 sites, run four at once and reuse results for a week", async () => {
  let active = 0, peak = 0, calls = 0, now = 0;
  const icons = new Favicons(async () => {
    calls++;
    peak = Math.max(++active, peak);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return Buffer.alloc(1);
  }, () => now);
  await Promise.all(Array.from({ length: 256 }, (_, i) => icons.get(`https://${i % 192}.example.org/${i}`)));
  assert.equal(peak, 4);
  await icons.get("http://0.example.org");
  assert.equal(calls, 192);
  now += 7 * 86400000;
  await icons.get("https://0.example.org");
  assert.equal(calls, 193);
});

test("confirmed misses retry after six hours while upstream failures return failed and retry after five minutes", async () => {
  let now = 0, missCalls = 0, failCalls = 0;
  const missingIcons = new Favicons(async () => { missCalls++; return null; }, () => now);
  assert.deepEqual(await missingIcons.get("https://missing.example.org"), { status: "missing" });
  await missingIcons.get("https://missing.example.org");
  assert.equal(missCalls, 1);
  now += 6 * 3600000;
  await missingIcons.get("https://missing.example.org");
  assert.equal(missCalls, 2);

  const failedIcons = new Favicons(async () => { failCalls++; throw new Error("ETIMEDOUT"); }, () => now);
  assert.deepEqual(await failedIcons.get("https://flaky.example.org"), { status: "failed" });
  await failedIcons.get("https://flaky.example.org");
  assert.equal(failCalls, 1);
  now += 5 * 60_000;
  await failedIcons.get("https://flaky.example.org");
  assert.equal(failCalls, 2);
});
