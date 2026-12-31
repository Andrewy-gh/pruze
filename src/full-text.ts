import type { NewsletterIssue } from "./newsletter-issue.js";
import type { IncomingMessage } from "node:http";
import { Worker } from "node:worker_threads";
import {
  defaultResolve,
  defaultSend,
  OutboundError,
  outboundRequest,
  type OutboundResolve
} from "./outbound.js";

export class ExtractionError extends Error {
  constructor(readonly code: "unsafe_url" | "redirect_limit" | "too_large" | "non_html" |
    "restricted" | "empty" | "timeout" | "fetch_failed") {
    super(code);
  }
}

const HEADERS = {
  "User-Agent": "Pruze/1.0 (on-demand article reader)",
  Accept: "text/html",
  "Accept-Encoding": "identity"
};

function request(url: URL, address: string, signal: AbortSignal, connected?: () => void): Promise<IncomingMessage> {
  return defaultSend(url, address, HEADERS, signal, connected);
}

const maxBytes = 2 * 1024 * 1024;
export async function download(
  link: string,
  signal: AbortSignal,
  send = request,
  resolve: OutboundResolve = defaultResolve,
  site = false
) {
  let response;
  try {
    response = await outboundRequest(link, {
      headers: HEADERS,
      signal,
      maxRedirects: 3,
      maxBytes,
      allowNonStandardPort: false,
      decodeCompression: site,
      validateHeaders: (status, headers, finalUrl) => {
        if (status === 401 || status === 402 || status === 403) throw new ExtractionError("restricted");
        if (status !== 200) throw new ExtractionError("fetch_failed");
        const encoding = headers["content-encoding"];
        if (typeof encoding === "string" && encoding.trim().toLowerCase() !== "identity" &&
            !(site && /^(?:x-)?gzip$/i.test(encoding.trim()))) {
          throw new ExtractionError("fetch_failed");
        }
        const type = typeof headers["content-type"] === "string" ? headers["content-type"] : "";
        const mime = type.split(";")[0].trim().toLowerCase();
        if (site && (mime === "application/gzip" || mime === "application/x-gzip" ||
            (mime === "application/octet-stream" && /\.xml\.gz$/i.test(finalUrl.pathname)))) {
          return "gzip";
        }
        if (
          !(site && /^(?:application\/(?:feed\+json|json|xml)|text\/xml)\s*(;|$)/i.test(type)) &&
          !/^text\/html\s*(;|$)/i.test(type)
        ) {
          throw new ExtractionError("non_html");
        }
      },
      send: (url, address, _headers, reqSignal, connected) => send(url, address, reqSignal, connected),
      resolve
    });
  } catch (error) {
    if (error instanceof ExtractionError) throw error;
    if (error instanceof OutboundError) throw new ExtractionError(error.code);
    throw new ExtractionError("fetch_failed");
  }

  const { headers, bytes, url } = response;
  const type = typeof headers["content-type"] === "string" ? headers["content-type"] : "";
  return { bytes, url, type };
}

export function extractFullText(link: string, timeout = 12000, fetchPage = download): Promise<string> {
  return runReader<string>(link, timeout, fetchPage, "html");
}

export function extractNewsletterIssue(link: string, timeout = 12000, fetchPage = download): Promise<NewsletterIssue> {
  const target = URL.parse(link);
  if (!target) return Promise.reject(new ExtractionError("unsafe_url"));
  for (const key of [...target.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$|msclkid$|mc_cid$|mc_eid$)/i.test(key)) target.searchParams.delete(key);
  }
  return runReader<NewsletterIssue>(target.href, timeout, fetchPage, "issue");
}

// Bound both DNS/network time and synchronous DOM work on hostile documents.
async function runReader<T>(link: string, timeout: number, fetchPage: typeof download, mode: "html" | "issue"): Promise<T> {
  const controller = new AbortController();
  let worker: Worker | undefined;
  const deadline = setTimeout(() => controller.abort(), timeout);
  try {
    return await new Promise<T>((resolve, reject) => {
      const { signal } = controller;
      signal.onabort = () => reject(new ExtractionError("timeout"));
      fetchPage(link, signal).then(page => {
        signal.throwIfAborted();
        worker = new Worker(new URL("./reader-worker.js", import.meta.url), {
          workerData: { ...page, mode }, resourceLimits: { maxOldGenerationSizeMb: 128 }
        });
        worker.once("message", result => result[mode] ? resolve(result[mode]) : reject(new ExtractionError(result.code)));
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
