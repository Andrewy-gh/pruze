import { preview, saveSite } from "./website.js";
import { setTimeout as sleep } from "node:timers/promises";
import { advertisedFeeds, describeFeed, feedAddress, isFeed, normalizeArticles } from "./feed-model.js";
import { OutboundError, outboundRequest, parseAllowedPrivateHosts } from "./outbound.js";
import type { Store } from "./store.js";
import type { StoredSubscription } from "./types.js";

const timeoutMs = 12_000;
const maxFeedBytes = 5 * 1024 * 1024;
/** A refresh request skips feeds that were fetched more recently than this. */
const freshForMs = 5 * 60_000;

export type FeedTransport = (url: URL, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

/** A feed found directly or advertised by a web page. */
export interface FeedCandidate {
  title: string;
  xmlUrl: string;
  htmlUrl: string;
}

function webUrl(value: string): URL {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Only HTTP and HTTPS addresses are supported.");
  }
  if (url.username || url.password) {
    throw new Error("Feed addresses cannot contain credentials.");
  }
  return url;
}

async function outboundFeedFetch(
  url: URL,
  init: { headers: Record<string, string>; signal: AbortSignal }
): Promise<Response> {
  const res = await outboundRequest(url.href, {
    headers: {
      "accept-encoding": "gzip, deflate, identity",
      ...init.headers
    },
    signal: init.signal,
    maxRedirects: 5,
    maxBytes: maxFeedBytes,
    allowNonStandardPort: true,
    allowPrivateHosts: parseAllowedPrivateHosts(),
    decodeCompression: true
  });
  const responseHeaders = new Headers();
  for (const [key, value] of Object.entries(res.headers)) {
    if (key.toLowerCase() === "content-encoding" || key.toLowerCase() === "content-length") continue;
    if (typeof value === "string") responseHeaders.set(key, value);
    else if (Array.isArray(value)) responseHeaders.set(key, value.join(", "));
  }
  const body = res.status === 204 || res.status === 304 ? null : new Uint8Array(res.bytes);
  const response = new Response(body, { status: res.status, headers: responseHeaders });
  Object.defineProperty(response, "url", { value: res.url });
  return response;
}

function request(url: URL, headers: Record<string, string>, signal: AbortSignal, send: FeedTransport = outboundFeedFetch): Promise<Response> {
  return send(url, {
    headers: {
      accept:
        "application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.8, */*;q=0.5",
      "user-agent": "Pruze/1.0",
      ...headers
    },
    signal
  });
}

function requestError(error: unknown, signal: AbortSignal): string {
  if (error instanceof OutboundError) {
    if (error.code === "unsafe_url") return "That address is not allowed.";
    if (error.code === "redirect_limit") return "The site redirected too many times.";
    if (error.code === "too_large") return "The feed response was too large.";
    if (error.code === "timeout") return "The site took too long to answer.";
    return "The site could not be reached.";
  }
  if (signal.aborted || (error instanceof Error && error.name === "TimeoutError")) {
    return "The site took too long to answer.";
  }
  if (error instanceof TypeError) return "The site could not be reached.";
  return error instanceof Error ? error.message : "The feed could not be loaded.";
}

/** Decodes with the charset from the HTTP header or XML declaration, not always UTF-8. */
async function readText(response: Response, maxBytes = maxFeedBytes): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new OutboundError("too_large");
  }
  let bytes: Uint8Array;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new OutboundError("too_large");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    bytes = Buffer.concat(chunks, size);
  } else {
    bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new OutboundError("too_large");
  }
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 200));
  const charset =
    response.headers.get("content-type")?.match(/charset=["']?([\w-]+)/i)?.[1] ||
    head.match(/<\?xml[^>]*encoding=["']([\w-]+)["']/i)?.[1] ||
    "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** `url` is where the page was found after any redirects. */
async function fetchPage(address: string, send: FeedTransport = outboundFeedFetch): Promise<{ text: string; url: string }> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await request(webUrl(address), {}, signal, send);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`The site answered with HTTP ${response.status}.`);
    }
    return { text: await readText(response), url: response.url || address };
  } catch (error) {
    throw new Error(requestError(error, signal));
  }
}

/** Finds feeds at an address that may be a feed or an ordinary web page. */
export async function discoverFeeds(input: string, send: FeedTransport = outboundFeedFetch): Promise<FeedCandidate[]> {
  // Reddit names its feeds predictably but does not advertise them to every client.
  const subreddit = input.trim().match(/^(?:(?:https?:\/\/)?(?:www\.)?reddit\.com)?\/?r\/(\w+)\/?$/i)?.[1];
  const trimmed = subreddit ? `https://www.reddit.com/r/${subreddit}/.rss` : input.trim();
  const address = feedAddress(
    /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  );
  const { text, url: page } = await fetchPage(address, send);
  const candidate = (xmlUrl: string, xml: string): FeedCandidate => {
    const { title, htmlUrl } = describeFeed(xml);
    return {
      title: title || new URL(xmlUrl).hostname,
      xmlUrl,
      htmlUrl: htmlUrl || new URL(xmlUrl).origin
    };
  };
  if (isFeed(text)) return [candidate(address, text)];

  const working = async (urls: string[]): Promise<FeedCandidate[]> => {
    const results = await Promise.all(
      urls.map(async (url) => {
        try {
          const { text: xml } = await fetchPage(url, send);
          return isFeed(xml) ? candidate(url, xml) : null;
        } catch {
          return null;
        }
      })
    );
    return results.filter((result) => result !== null);
  };

  const advertised = await working([...new Set(advertisedFeeds(text, page))].slice(0, 5));
  if (advertised.length) return advertised;
  const guesses = ["/feed", "/feeds", "/rss", "/rss.xml", "/feed.xml", "/atom.xml", "/index.xml"].map((path) =>
    new URL(path, page).toString()
  );
  return working(guesses);
}

type RefreshOptions = {
  concurrency: number;
  perHostConcurrency: number;
  timeoutMs: number;
  maxBytes: number;
  retryBaseMs: number;
  retryCapMs: number;
  delay: (ms: number) => Promise<void>;
  random: () => number;
  now: () => number;
  fetch: FeedTransport;
  inspectSite: typeof preview;
};

type FeedAttempt =
  | { kind: "notModified" }
  | { kind: "feed"; xml: string; etag: string; lastModified: string }
  | { kind: "failure"; error: string; retry: false }
  | { kind: "failure"; error: string; retry: true; retryAfter: string | null };

function retryAfterMs(value: string | null, now: number): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  return Math.max(0, Date.parse(value) - now) || 0;
}

/** Fetches subscribed feeds and records the final outcome of each refresh. */
export class Refresher {
  private running: Promise<void> | null = null;
  private requested = false;
  private retrying = 0;
  private readonly options: RefreshOptions;
  private readonly pending: { host: string; start: () => void }[] = [];
  private readonly activeByHost = new Map<string, number>();
  private active = 0;

  constructor(private readonly store: Store, options: Partial<RefreshOptions> = {}) {
    this.options = {
      concurrency: 12,
      perHostConcurrency: 2,
      timeoutMs,
      maxBytes: maxFeedBytes,
      retryBaseMs: 500,
      retryCapMs: 10_000,
      delay: sleep,
      random: Math.random,
      now: Date.now,
      inspectSite: preview,
      fetch: outboundFeedFetch,
      ...options
    };
  }

  /** Whether a refresh that a client may be waiting for is running. */
  get isRefreshing(): boolean {
    return this.running !== null || this.retrying > 0;
  }

  /**
   * Fetches every stale feed. A call made while a refresh is running joins it, and that refresh
   * then looks again for stale feeds, so subscriptions added meanwhile are fetched too.
   */
  refreshAll(): Promise<void> {
    this.requested = true;
    this.running ??= this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Starts a refresh nobody waits for. A failure is logged, since it must not stop the server. */
  refreshInBackground(): void {
    this.refreshAll().catch((error: unknown) => console.error("Refresh failed:", error));
  }

  /** Fetches these feeds now, however recently they were tried, without anybody waiting. */
  retryInBackground(ids: string[]): void {
    const feeds = [...new Set(ids)].map((id) => this.store.subscription(id)).filter((feed) => feed !== null);
    this.retrying += 1;
    this.refresh(feeds)
      .catch((error: unknown) => console.error("Retry failed:", error))
      .finally(() => {
        this.retrying -= 1;
      });
  }

  private async run(): Promise<void> {
    while (this.requested) {
      this.requested = false;
      const staleBefore = Date.now() - freshForMs;
      await this.refresh(this.store.subscriptions().filter((item) => item.fetchedAt < staleBefore));
    }
    this.store.lastRefreshAt = Date.now();
  }

  /** Refreshes the supplied subscriptions using the shared request limits. */
  async refresh(subscriptions: StoredSubscription[]): Promise<void> {
    await Promise.all(subscriptions.map((subscription) => this.refreshOne(subscription)));
  }

  private startPending(): void {
    while (this.active < this.options.concurrency) {
      // Take the oldest eligible request, skipping hosts that are already at capacity.
      const index = this.pending.findIndex(
        ({ host }) => (this.activeByHost.get(host) ?? 0) < this.options.perHostConcurrency
      );
      if (index < 0) return;
      const [next] = this.pending.splice(index, 1);
      this.active++;
      this.activeByHost.set(next.host, (this.activeByHost.get(next.host) ?? 0) + 1);
      next.start();
    }
  }

  private attempt(url: URL, headers: Record<string, string>): Promise<FeedAttempt> {
    return this.limited(url.host, () => this.fetchFeed(url, headers));
  }

  private limited<T>(host: string, run: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      this.pending.push({
        host,
        start: () => {
          void run().finally(() => {
            this.active--;
            const remaining = (this.activeByHost.get(host) ?? 1) - 1;
            if (remaining) this.activeByHost.set(host, remaining);
            else this.activeByHost.delete(host);
            this.startPending();
          }).then(resolve, reject);
        }
      });
      this.startPending();
    });
  }

  private async fetchFeed(url: URL, headers: Record<string, string>): Promise<FeedAttempt> {
    const signal = AbortSignal.timeout(this.options.timeoutMs);
    try {
      const response = await request(url, headers, signal, this.options.fetch);
      if (response.status === 304) return { kind: "notModified" };
      if (!response.ok) {
        const { status } = response;
        const error = `The site answered with HTTP ${status}.`;
        await response.body?.cancel().catch(() => {});
        if (status === 408 || status === 429 || (status >= 500 && status < 600)) {
          return { kind: "failure", error, retry: true, retryAfter: response.headers.get("retry-after") };
        }
        return { kind: "failure", error, retry: false };
      }
      const xml = await readText(response, this.options.maxBytes);
      if (!isFeed(xml)) return { kind: "failure", error: "This address no longer returns a feed.", retry: false };
      return {
        kind: "feed",
        xml,
        etag: response.headers.get("etag") ?? "",
        lastModified: response.headers.get("last-modified") ?? ""
      };
    } catch (error) {
      const retry = !(error instanceof OutboundError && ["unsafe_url", "redirect_limit", "too_large"].includes(error.code));
      return { kind: "failure", error: requestError(error, signal), retry, retryAfter: null };
    }
  }

  private async fetchWithRetries(url: URL, headers: Record<string, string>): Promise<FeedAttempt> {
    const { delay, now, random, retryBaseMs, retryCapMs } = this.options;
    for (let retries = 0; ; retries++) {
      const result = await this.attempt(url, headers);
      if (result.kind !== "failure" || !result.retry || retries === 2) return result;
      const minimum = retryAfterMs(result.retryAfter, now());
      if (minimum > retryCapMs) return result;
      const backoff = retryBaseMs * 2 ** retries * (0.5 + random());
      await delay(Math.max(minimum, Math.min(backoff, retryCapMs)));
    }
  }

  private readonly inspecting = new Map<string, Promise<void>>();

  private async refreshOne(subscription: StoredSubscription): Promise<void> {
    try {
      if (subscription.kind === "newsletter") return;
      if (subscription.kind === "website" || subscription.kind === "monitor") {
        const site = this.store.site(subscription.id);
        if (!site) return;
        const id = subscription.id;
        const running = this.inspecting.get(id);
        if (running) return await running;
        const inspect = this.limited(new URL(site.url).host, async () => {
          const page = await this.options.inspectSite(site);
          const current = this.store.site(id);
          if (!current || current.selector !== site.selector || !this.store.subscription(id)) return;
          if (page.entries.length) {
            saveSite(this.store, subscription, site, page);
          } else {
            const failures = (current.failures || 0) + 1;
            this.store.setSite(id, { ...current, failures });
            this.store.recordFetch(id, { error: failures >= 2 ? "Repair website selection" : "No matches. Retrying on next refresh." });
          }
        });
        this.inspecting.set(id, inspect);
        try { await inspect; } finally { this.inspecting.delete(id); }
        return;
      }
      const url = webUrl(feedAddress(subscription.xmlUrl));
      if (url.username || url.password) throw new Error("Feed addresses cannot contain credentials.");
      const headers: Record<string, string> = {};
      if (subscription.etag) headers["if-none-match"] = subscription.etag;
      if (subscription.lastModified) headers["if-modified-since"] = subscription.lastModified;

      const result = await this.fetchWithRetries(url, headers);
      if (result.kind === "failure") {
        this.store.recordFetch(subscription.id, { error: result.error });
        return;
      }
      if (result.kind === "notModified") {
        this.store.recordFetch(subscription.id, {});
        return;
      }
      this.store.saveArticles(subscription, normalizeArticles(result.xml, subscription));
      this.store.recordFetch(subscription.id, {
        etag: result.etag,
        lastModified: result.lastModified
      });
    } catch (error) {
      this.store.recordFetch(subscription.id, {
        error: error instanceof Error ? error.message : "The feed could not be loaded."
      });
    }
  }
}
