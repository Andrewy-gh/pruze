import { lookup } from "node:dns/promises";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import ipaddr from "ipaddr.js";

export class UnsafeUrlError extends Error {
  constructor(message = "This feed address is not allowed.") {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

export type ResolveHost = (host: string) => Promise<Array<{ address: string }>>;

export function isPublicIp(address: string): boolean {
  let ip: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    ip = ipaddr.parse(address);
  } catch {
    return false;
  }
  // Azure WireServer is host-local despite its globally numbered address.
  if (ip.toString() === "168.63.129.16") return false;
  if (ip.range() !== "unicast") return false;
  if (ip.kind() === "ipv6" && (ip.toByteArray()[0] >> 5) !== 1) return false;
  return true;
}

export async function resolveCheckedAddress(
  url: URL,
  signal: AbortSignal,
  options: { allowPrivateNetworks?: boolean; resolve?: ResolveHost } = {}
): Promise<string> {
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new UnsafeUrlError("Only HTTP and HTTPS addresses are supported.");
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError("Feed addresses cannot contain credentials.");
  }
  const resolve = options.resolve ?? ((host: string) => lookup(host, { all: true, order: "ipv4first" }));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await resolve(host);
  signal.throwIfAborted();
  if (!addresses.length) {
    throw new UnsafeUrlError("The site address could not be resolved.");
  }
  if (!options.allowPrivateNetworks && addresses.some(({ address }) => !isPublicIp(address))) {
    throw new UnsafeUrlError("Private or local network addresses are blocked.");
  }
  return addresses[0].address;
}

function sendPinnedRequest(
  url: URL,
  address: string,
  headers: Record<string, string>,
  signal: AbortSignal
): Promise<IncomingMessage> {
  const get = url.protocol === "https:" ? httpsGet : httpGet;
  const family = address.includes(":") ? 6 : 4;
  return new Promise((resolve, reject) => {
    get(
      url,
      {
        signal,
        agent: false,
        family,
        lookup: (_, _options, done) => done(null, address, family),
        headers: { "accept-encoding": "identity", ...headers }
      },
      resolve
    ).on("error", reject);
  });
}

function toWebHeaders(raw: IncomingMessage["headers"]): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function decodedStream(response: IncomingMessage): Readable {
  const encoding = response.headers["content-encoding"]?.toLowerCase().trim();
  if (!encoding || encoding === "identity") return response;
  const decoder =
    encoding === "gzip" || encoding === "x-gzip"
      ? createGunzip()
      : encoding === "deflate"
        ? createInflate()
        : encoding === "br"
          ? createBrotliDecompress()
          : null;
  if (!decoder) {
    response.destroy();
    throw new UnsafeUrlError("Unsupported response encoding.");
  }
  response.on("error", (error) => decoder.destroy(error));
  decoder.on("close", () => response.destroy());
  return response.pipe(decoder);
}

export interface PinnedFetchOptions {
  headers?: Record<string, string>;
  signal: AbortSignal;
  allowPrivateNetworks?: boolean;
  maxRedirects?: number;
  resolve?: ResolveHost;
}

export async function pinnedFetch(input: URL | string, options: PinnedFetchOptions): Promise<Response> {
  const { headers = {}, signal, allowPrivateNetworks = false, maxRedirects = 5, resolve } = options;
  let current = typeof input === "string" ? URL.parse(input) : input;
  if (!current) throw new UnsafeUrlError("Invalid feed address.");

  for (let redirects = 0; ; redirects++) {
    const address = await resolveCheckedAddress(current, signal, { allowPrivateNetworks, resolve });
    const response = await sendPinnedRequest(current, address, headers, signal);
    const status = response.statusCode ?? 0;

    if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
      response.destroy();
      if (redirects >= maxRedirects) throw new UnsafeUrlError("Too many redirects.");
      const next = URL.parse(response.headers.location, current);
      if (!next) throw new UnsafeUrlError("Invalid redirect address.");
      current = next;
      continue;
    }

    const webHeaders = toWebHeaders(response.headers);
    const isNullBody = status === 204 || status === 205 || status === 304;
    if (isNullBody) {
      response.destroy();
      const empty = new Response(null, { status, headers: webHeaders });
      Object.defineProperty(empty, "url", { value: current.href });
      return empty;
    }

    const stream = decodedStream(response);
    const onAbort = () => {
      stream.destroy(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
      response.destroy();
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    stream.once("end", cleanup);
    stream.once("close", cleanup);
    stream.once("error", cleanup);

    const webResponse = new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
      status,
      headers: webHeaders
    });
    Object.defineProperty(webResponse, "url", { value: current.href });
    return webResponse;
  }
}
