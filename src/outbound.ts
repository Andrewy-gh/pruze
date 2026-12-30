import { lookup } from "node:dns/promises";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { createGunzip, createInflate } from "node:zlib";
import ipaddr from "ipaddr.js";

export type OutboundErrorCode =
  | "unsafe_url"
  | "redirect_limit"
  | "too_large"
  | "timeout"
  | "fetch_failed";

export class OutboundError extends Error {
  constructor(readonly code: OutboundErrorCode, message?: string) {
    super(message || code);
  }
}

export type ResolvedAddress = { address: string; family: number };
export type OutboundResolve = (host: string, onlyIpv4?: boolean) => Promise<ResolvedAddress[]>;
export type OutboundSend = (
  url: URL,
  address: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  connected?: () => void
) => Promise<IncomingMessage>;

export interface OutboundOptions {
  headers?: Record<string, string>;
  signal: AbortSignal;
  maxRedirects?: number;
  maxBytes?: number;
  allowNonStandardPort?: boolean;
  allowPrivateHosts?: Iterable<string>;
  onlyIpv4?: boolean;
  decodeCompression?: boolean;
  decodeGzipFile?: boolean;
  allowedProtocols?: readonly string[];
  validateHeaders?: (status: number, headers: IncomingMessage["headers"]) => void;
  send?: OutboundSend;
  resolve?: OutboundResolve;
}

export interface OutboundResponse {
  status: number;
  headers: IncomingMessage["headers"];
  bytes: Buffer;
  url: string;
}

const CLOUD_METADATA_IPS = new Set(["169.254.169.254", "168.63.129.16", "fd00:ec2::254"]);

function canonicalHost(host: string): string {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (ipaddr.isValid(clean)) {
    const parsed = ipaddr.parse(clean);
    const normalized = parsed.kind() === "ipv6" && (parsed as ipaddr.IPv6).isIPv4MappedAddress()
      ? (parsed as ipaddr.IPv6).toIPv4Address()
      : parsed;
    return normalized.toString().toLowerCase();
  }
  return clean;
}

export function parseAllowedPrivateHosts(raw = process.env.ALLOWED_PRIVATE_HOSTS || ""): Set<string> {
  return new Set(
    raw
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map(canonicalHost)
  );
}

/** Returns true only for globally routable unicast IPs (excluding cloud metadata / WireServer). */
export function isPublicAddress(address: string, onlyIpv4 = false): boolean {
  if (!ipaddr.isValid(address)) return false;
  const parsed = ipaddr.parse(address);
  if (onlyIpv4 && parsed.kind() !== "ipv4") return false;
  const normalized = parsed.kind() === "ipv6" && (parsed as ipaddr.IPv6).isIPv4MappedAddress()
    ? (parsed as ipaddr.IPv6).toIPv4Address()
    : parsed;
  if (onlyIpv4 && normalized.kind() !== "ipv4") return false;
  if (CLOUD_METADATA_IPS.has(normalized.toString().toLowerCase())) return false;
  if (normalized.range() !== "unicast") return false;
  if (normalized.kind() === "ipv6" && (normalized.toByteArray()[0] >> 5) !== 1) return false;
  return true;
}

function isMetadataAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return true;
  const parsed = ipaddr.parse(address);
  const normalized = parsed.kind() === "ipv6" && (parsed as ipaddr.IPv6).isIPv4MappedAddress()
    ? (parsed as ipaddr.IPv6).toIPv4Address()
    : parsed;
  return CLOUD_METADATA_IPS.has(normalized.toString().toLowerCase());
}

export function isAddressAllowed(
  hostname: string,
  address: string,
  allowlist: Set<string>,
  onlyIpv4 = false
): boolean {
  if (isMetadataAddress(address)) return false;
  if (isPublicAddress(address, onlyIpv4)) return true;
  if (onlyIpv4 && (!ipaddr.isValid(address) || ipaddr.parse(address).kind() !== "ipv4")) return false;
  // Match only the canonical requested URL host so an allowlisted IP cannot authorize arbitrary virtual hosts.
  return allowlist.has(canonicalHost(hostname));
}

export function defaultSend(
  url: URL,
  address: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  connected?: () => void
): Promise<IncomingMessage> {
  // Pin the socket to the verified address while preserving hostname for TLS SNI and Host header.
  const get = url.protocol === "https:" ? httpsGet : httpGet;
  return new Promise((resolve, reject) => {
    const req = get(
      url,
      {
        signal,
        agent: false,
        family: address.includes(":") ? 6 : 4,
        lookup: (_, _options, done) => done(null, address, address.includes(":") ? 6 : 4),
        headers
      },
      resolve
    );
    if (connected) {
      req.once("socket", socket => {
        socket.once(url.protocol === "https:" ? "secureConnect" : "connect", connected);
      });
    }
    req.once("upgrade", (_res, socket) => {
      socket.destroy();
      reject(new Error("HTTP protocol upgrades are not supported."));
    });
    req.once("error", reject);
    req.once("close", () => reject(new Error("Connection closed before response.")));
  });
}

export function defaultResolve(host: string, onlyIpv4 = false): Promise<ResolvedAddress[]> {
  return lookup(host, onlyIpv4 ? { all: true, family: 4 } : { all: true, order: "ipv4first" });
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new OutboundError("timeout", "The site took too long to answer."));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new OutboundError("timeout", "The site took too long to answer."));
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

async function readBounded(stream: AsyncIterable<Buffer | Uint8Array>, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      throw new OutboundError("too_large", "Response exceeds size limit.");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function outboundRequest(link: string, options: OutboundOptions): Promise<OutboundResponse> {
  const {
    headers = {},
    signal,
    maxRedirects = 5,
    maxBytes = 5 * 1024 * 1024,
    allowNonStandardPort = false,
    onlyIpv4 = false,
    decodeCompression = false,
    allowedProtocols = ["http:", "https:"],
    send = defaultSend,
    resolve = defaultResolve
  } = options;
  const allowlist = options.allowPrivateHosts
    ? new Set([...options.allowPrivateHosts].map((h) => h.trim()).filter(Boolean).map(canonicalHost))
    : new Set<string>();

  let url = URL.parse(link);
  for (let redirects = 0; ; redirects++) {
    if (
      !url ||
      !allowedProtocols.includes(url.protocol) ||
      url.username ||
      url.password ||
      (!allowNonStandardPort && url.port)
    ) {
      throw new OutboundError("unsafe_url", "Unsafe or unsupported URL.");
    }

    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    let rawAddresses: ResolvedAddress[];
    try {
      rawAddresses = await withAbort(resolve(hostname, onlyIpv4), signal);
    } catch (error) {
      if (error instanceof OutboundError) throw error;
      if (signal.aborted) throw new OutboundError("timeout", "The site took too long to answer.");
      throw new OutboundError("fetch_failed", error instanceof Error ? error.message : "DNS lookup failed.");
    }
    if (signal.aborted) throw new OutboundError("timeout", "The site took too long to answer.");

    const addresses = onlyIpv4
      ? rawAddresses.filter(({ address }) => ipaddr.isValid(address) && ipaddr.parse(address).kind() === "ipv4")
      : rawAddresses;

    if (!addresses.length || addresses.some(({ address }) => !isAddressAllowed(hostname, address, allowlist, onlyIpv4))) {
      throw new OutboundError("unsafe_url", "Refused non-public network address.");
    }

    let response: IncomingMessage | undefined;
    let lastError: unknown;
    for (let i = 0; i < addresses.length; i++) {
      const candidate = addresses[i];
      const hasMore = i < addresses.length - 1;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let connectController: AbortController | undefined;
      let attemptSignal = signal;
      if (hasMore) {
        connectController = new AbortController();
        connectTimer = setTimeout(() => connectController!.abort(), 4000);
        attemptSignal = AbortSignal.any([signal, connectController.signal]);
      }
      try {
        response = await send(url, candidate.address, headers, attemptSignal, () => clearTimeout(connectTimer));
        if (connectTimer) clearTimeout(connectTimer);
        break;
      } catch (error) {
        if (connectTimer) clearTimeout(connectTimer);
        if (signal.aborted) {
          throw new OutboundError("timeout", "The site took too long to answer.");
        }
        lastError = error;
      }
    }
    if (!response) {
      throw new OutboundError(
        "fetch_failed",
        lastError instanceof Error ? lastError.message : "The site could not be reached."
      );
    }

    try {
      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        if (redirects >= maxRedirects) {
          throw new OutboundError("redirect_limit", "Too many redirects.");
        }
        url = URL.parse(response.headers.location, url);
        continue;
      }

      options.validateHeaders?.(status, response.headers);

      if (status === 204 || status === 304) {
        return {
          status,
          headers: response.headers,
          bytes: Buffer.alloc(0),
          url: url.href
        };
      }

      const declaredLength = Number(response.headers["content-length"]);
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        throw new OutboundError("too_large", "Response exceeds size limit.");
      }

      let bytes: Buffer;
      try {
        let encoding = typeof response.headers["content-encoding"] === "string"
          ? response.headers["content-encoding"].trim().toLowerCase()
          : "";
        if (options.decodeGzipFile && (!encoding || encoding === "identity") &&
            /^application\/(?:x-)?gzip\s*(?:;|$)/i.test(response.headers["content-type"] || "")) {
          encoding = "gzip";
        }
        if (decodeCompression && (encoding === "gzip" || encoding === "x-gzip" || encoding === "deflate")) {
          const decoder = encoding === "deflate" ? createInflate() : createGunzip();
          const onAbort = () => {
            const abortErr = new OutboundError("timeout", "The site took too long to answer.");
            response.destroy(abortErr);
            decoder.destroy(abortErr);
          };
          const onSourceError = (err: Error) => decoder.destroy(err);
          const onSourceClose = () => {
            if (!response.complete && !decoder.destroyed && !decoder.writableEnded) {
              decoder.destroy(new OutboundError("fetch_failed", "Connection closed before response completed."));
            }
          };
          signal.addEventListener("abort", onAbort, { once: true });
          response.on("error", onSourceError);
          response.on("close", onSourceClose);
          response.pipe(decoder);
          try {
            bytes = await readBounded(decoder, maxBytes);
          } finally {
            signal.removeEventListener("abort", onAbort);
            response.off("error", onSourceError);
            response.off("close", onSourceClose);
            decoder.destroy();
          }
        } else {
          bytes = await readBounded(response, maxBytes);
        }
      } catch (error) {
        if (error instanceof OutboundError) throw error;
        if (signal.aborted || (error instanceof Error && error.name === "TimeoutError")) {
          throw new OutboundError("timeout", "The site took too long to answer.");
        }
        throw new OutboundError("fetch_failed", error instanceof Error ? error.message : "Failed reading response.");
      }

      return {
        status,
        headers: response.headers,
        bytes,
        url: url.href
      };
    } finally {
      response.destroy();
    }
  }
}
