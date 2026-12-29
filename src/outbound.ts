import type { LookupAddress } from "node:dns";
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

export type ResolveHost = (host: string) => Promise<Array<{ address: string; family?: number }>>;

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

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

export async function resolveCheckedAddresses(
  url: URL,
  signal: AbortSignal,
  options: { allowPrivateNetworks?: boolean; resolve?: ResolveHost } = {}
): Promise<LookupAddress[]> {
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new UnsafeUrlError("Only HTTP and HTTPS addresses are supported.");
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError("Feed addresses cannot contain credentials.");
  }
  const resolve = options.resolve ?? ((host: string) => lookup(host, { all: true, order: "ipv4first" }));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const rawAddresses = await awaitWithSignal(resolve(host), signal);
  signal.throwIfAborted();
  if (!rawAddresses.length) {
    throw new UnsafeUrlError("The site address could not be resolved.");
  }
  if (!options.allowPrivateNetworks && rawAddresses.some(({ address }) => !isPublicIp(address))) {
    throw new UnsafeUrlError("Private or local network addresses are blocked.");
  }
  return rawAddresses.map(({ address, family }) => ({
    address,
    family: family ?? (address.includes(":") ? 6 : 4)
  }));
}

export type SendPinnedRequest = (
  url: URL,
  addresses: LookupAddress[],
  headers: Record<string, string>,
  signal: AbortSignal
) => Promise<IncomingMessage>;

function sendPinnedRequest(
  url: URL,
  addresses: LookupAddress[],
  headers: Record<string, string>,
  signal: AbortSignal
): Promise<IncomingMessage> {
  const get = url.protocol === "https:" ? httpsGet : httpGet;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const req = get(
      url,
      {
        signal,
        agent: false,
        lookup: (_, options, done) => {
          if (typeof options === "object" && options.all) {
            done(null, addresses);
          } else {
            done(null, addresses[0].address, addresses[0].family);
          }
        },
        headers: { "accept-encoding": "identity", ...headers }
      },
      (res) => finish(() => resolve(res))
    );
    req.once("upgrade", (_res, socket) => {
      socket.destroy();
      finish(() => reject(new Error("HTTP protocol upgrades are not supported.")));
    });
    req.once("error", (error) => finish(() => reject(error)));
    req.once("close", () => finish(() => reject(new Error("The connection closed before a response was received."))));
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
  send?: SendPinnedRequest;
}

export async function pinnedFetch(input: URL | string, options: PinnedFetchOptions): Promise<Response> {
  const {
    headers = {},
    signal,
    allowPrivateNetworks = false,
    maxRedirects = 5,
    resolve,
    send = sendPinnedRequest
  } = options;
  let current = typeof input === "string" ? URL.parse(input) : input;
  if (!current) throw new UnsafeUrlError("Invalid feed address.");

  for (let redirects = 0; ; redirects++) {
    const addresses = await resolveCheckedAddresses(current, signal, { allowPrivateNetworks, resolve });
    const response = await send(current, addresses, headers, signal);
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
