import { isIP } from "node:net";
import { isPublicAddress, OutboundError, outboundRequest } from "./outbound.js";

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

// Only connect to a public IPv4 result.
export function publicAddress(ip: string): boolean {
  return isPublicAddress(ip, true);
}

function validIconBytes(bytes: Buffer): Buffer | null {
  // ICO or PNG only. Never serve arbitrary site HTML or SVG from our origin.
  return bytes.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0])) ||
    bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ? bytes : null;
}

export async function readIcon(body: AsyncIterable<Buffer>): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > maxBytes) return null;
    chunks.push(chunk);
  }
  return validIconBytes(Buffer.concat(chunks));
}

async function download(hostname: string): Promise<Buffer | null> {
  try {
    const response = await outboundRequest(`https://${hostname}/favicon.ico`, {
      signal: AbortSignal.timeout(5000),
      maxRedirects: 0,
      maxBytes,
      onlyIpv4: true,
      allowedProtocols: ["https:"]
    });
    if (response.status === 429 || response.status >= 500) {
      throw new Error(`Upstream HTTP ${response.status}`);
    }
    if (response.status !== 200) return null;
    return validIconBytes(response.bytes);
  } catch (error) {
    if (error instanceof OutboundError && error.code === "too_large") return null;
    throw error;
  }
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
