import { lookup } from "node:dns/promises";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { Worker } from "node:worker_threads";
import ipaddr from "ipaddr.js";

export class ExtractionError extends Error {
  constructor(readonly code: "unsafe_url" | "redirect_limit" | "too_large" | "non_html" |
    "restricted" | "empty" | "timeout" | "fetch_failed") {
    super(code);
  }
}

function request(url: URL, address: string, signal: AbortSignal): Promise<IncomingMessage> {
  // Pin this connection to the checked address. Keep the original hostname for TLS and Host.
  const get = url.protocol === "https:" ? httpsGet : httpGet;
  return new Promise((resolve, reject) => {
    get(url, {
      signal, agent: false, family: address.includes(":") ? 6 : 4,
      lookup: (_, options, done) => done(null, address, address.includes(":") ? 6 : 4),
      headers: { "User-Agent": "Pruze/1.0 (on-demand article reader)", Accept: "text/html", "Accept-Encoding": "identity" }
    }, resolve).on("error", reject);
  });
}

const maxBytes = 2 * 1024 * 1024;
export async function download(link: string, signal: AbortSignal, send = request,
  resolve = (host: string) => lookup(host, { all: true, order: "ipv4first" })) {
  let url = URL.parse(link);
  for (let redirects = 0; ; redirects++) {
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) {
      throw new ExtractionError("unsafe_url");
    }
    const addresses = await resolve(url.hostname.replace(/^\[|\]$/g, ""));
    signal.throwIfAborted();
    if (!addresses.length || addresses.some(({ address }) => {
      const ip = ipaddr.parse(address);
      // Azure WireServer is host-local despite its globally numbered address.
      if (ip.toString() === "168.63.129.16") return true;
      return ip.range() !== "unicast" || (ip.kind() === "ipv6" && (ip.toByteArray()[0] >> 5) !== 1);
    })) throw new ExtractionError("unsafe_url");

    const response = await send(url, addresses[0].address, signal);
    try {
      const status = response.statusCode;
      if (status && [301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        if (redirects >= 3) throw new ExtractionError("redirect_limit");
        url = URL.parse(response.headers.location, url);
        continue;
      }
      if (status === 401 || status === 402 || status === 403) throw new ExtractionError("restricted");
      if (status !== 200) throw new ExtractionError("fetch_failed");
      if (response.headers["content-encoding"] && response.headers["content-encoding"].toLowerCase() !== "identity") {
        throw new ExtractionError("fetch_failed");
      }
      const type = response.headers["content-type"] || "";
      if (!/^text\/html\s*(;|$)/i.test(type)) throw new ExtractionError("non_html");
      if (Number(response.headers["content-length"]) > maxBytes) throw new ExtractionError("too_large");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > maxBytes) throw new ExtractionError("too_large");
        chunks.push(chunk);
      }
      return { bytes: Buffer.concat(chunks), url: url.href, type };
    } finally {
      response.destroy();
    }
  }
}

// Bound both DNS/network time and synchronous DOM work on hostile documents.
export async function extractFullText(link: string, timeout = 12000, fetchPage = download): Promise<string> {
  const controller = new AbortController();
  let worker: Worker | undefined;
  const deadline = setTimeout(() => controller.abort(), timeout);
  try {
    return await new Promise<string>((resolve, reject) => {
      const { signal } = controller;
      signal.onabort = () => reject(new ExtractionError("timeout"));
      fetchPage(link, signal).then(page => {
        signal.throwIfAborted();
        worker = new Worker(new URL("./reader-worker.js", import.meta.url), {
          workerData: page, resourceLimits: { maxOldGenerationSizeMb: 128 }
        });
        worker.once("message", result => result.html ? resolve(result.html) : reject(new ExtractionError(result.code)));
        worker.once("error", reject);
        worker.once("exit", () => reject(new ExtractionError("empty")));
      }).catch(reject);
    });
  } catch (error) {
    throw error instanceof ExtractionError ? error : new ExtractionError("fetch_failed");
  } finally {
    clearTimeout(deadline);
    await worker?.terminate();
  }
}
