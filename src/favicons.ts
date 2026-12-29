import { lookup } from "node:dns";
import { get } from "node:https";
import { isIP } from "node:net";

const maxBytes = 128 * 1024;
const hour = 3_600_000;

export function iconHost(address: string): string | null {
  try {
    const url = new URL(address);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) return null;
    const host = url.hostname;
    return host.includes(".") && !isIP(host) && !host.startsWith("[") ? host : null;
  } catch {
    return null;
  }
}

// Only connect to a public IPv4 result. Check the actual socket lookup to avoid a second DNS resolution.
export function publicAddress(ip: string): boolean {
  const [a, b, c] = ip.split(".").map(Number);
  return isIP(ip) === 4 && a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113);
}

export async function readIcon(body: AsyncIterable<Buffer>): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > maxBytes) return null;
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  // ICO or PNG only. Never serve arbitrary site HTML or SVG from our origin.
  return bytes.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0])) ||
    bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ? bytes : null;
}

function download(hostname: string): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const request = get({
      hostname, path: "/favicon.ico", family: 4, agent: false, signal: AbortSignal.timeout(5000),
      lookup(host, _options, done) {
        lookup(host, 4, (error, address) => {
          if (error || !publicAddress(address)) done(error ?? new Error("Non-public address"), "", 4);
          else done(null, address, 4);
        });
      }
    }, (response) => {
      // No redirects, cookies, authorization headers or cleartext retries.
      if (response.statusCode && (response.statusCode === 429 || response.statusCode >= 500)) {
        response.destroy();
        reject(new Error(`Upstream HTTP ${response.statusCode}`));
        return;
      }
      if (response.statusCode !== 200 || Number(response.headers["content-length"]) > maxBytes) {
        response.destroy();
        resolve(null);
        return;
      }
      resolve(readIcon(response));
    });
    request.on("error", reject);
  });
}

export type FaviconResult =
  | { status: "ok"; bytes: Buffer }
  | { status: "missing" }
  | { status: "failed" };

export class Favicons {
  private readonly cache = new Map<string, { result: FaviconResult; expires: number }>();
  private readonly pending = new Map<string, Promise<FaviconResult>>();
  private readonly waiting: (() => void)[] = [];
  private active = 0;

  constructor(private readonly fetchIcon = download, private readonly now = Date.now) {}

  async get(address: string): Promise<FaviconResult> {
    const host = iconHost(address);
    if (!host) return { status: "missing" };
    const cached = this.cache.get(host);
    if (cached && cached.expires > this.now()) return cached.result;
    const existing = this.pending.get(host);
    if (existing) return existing;
    if (this.pending.size >= 256) return { status: "failed" };
    const task = this.load(host).finally(() => this.pending.delete(host));
    this.pending.set(host, task);
    return task;
  }

  private async load(host: string): Promise<FaviconResult> {
    if (this.active >= 4) await new Promise<void>((resume) => this.waiting.push(resume));
    else this.active++;
    try {
      let result: FaviconResult;
      let ttlMs: number;
      try {
        const bytes = await this.fetchIcon(host);
        if (bytes) {
          result = { status: "ok", bytes };
          ttlMs = 168 * hour;
        } else {
          result = { status: "missing" };
          ttlMs = 6 * hour;
        }
      } catch {
        // Distinguish transient upstream failures from confirmed misses so clients keep cached icons.
        result = { status: "failed" };
        ttlMs = 5 * 60_000;
      }
      this.cache.delete(host);
      if (this.cache.size >= 256) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(host, { result, expires: this.now() + ttlMs });
      return result;
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}
