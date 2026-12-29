import { setTimeout as sleep } from "node:timers/promises";
import { advertisedFeeds, describeFeed, feedAddress, isFeed, normalizeArticles } from "./feed-model.js";
import type { Store } from "./store.js";
import type { StoredSubscription } from "./types.js";

const timeoutMs = 12_000;
/** A refresh request skips feeds that were fetched more recently than this. */
const freshForMs = 5 * 60_000;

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
  return url;
}

function request(url: URL, headers: Record<string, string>, signal: AbortSignal, send = fetch): Promise<Response> {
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
  if (signal.aborted || (error instanceof Error && error.name === "TimeoutError")) {
    return "The site took too long to answer.";
  }
  if (error instanceof TypeError) return "The site could not be reached.";
  return error instanceof Error ? error.message : "The feed could not be loaded.";
}

/** Decodes with the charset from the HTTP header or XML declaration, not always UTF-8. */
async function readText(response: Response): Promise<string> {
  const bytes = new Uint8Array(await response.arrayBuffer());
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
async function fetchPage(address: string): Promise<{ text: string; url: string }> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await request(webUrl(address), {}, signal);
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
export async function discoverFeeds(input: string): Promise<FeedCandidate[]> {
  // Reddit names its feeds predictably but does not advertise them to every client.
  const subreddit = input.trim().match(/^(?:(?:https?:\/\/)?(?:www\.)?reddit\.com)?\/?r\/(\w+)\/?$/i)?.[1];
  const trimmed = subreddit ? `https://www.reddit.com/r/${subreddit}/.rss` : input.trim();
  const address = feedAddress(
    /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  );
  const { text, url: page } = await fetchPage(address);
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
          const { text: xml } = await fetchPage(url);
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
  retryBaseMs: number;
  retryCapMs: number;
  delay: (ms: number) => Promise<void>;
  random: () => number;
  now: () => number;
  fetch: typeof fetch;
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
      retryBaseMs: 500,
      retryCapMs: 10_000,
      delay: sleep,
      random: Math.random,
      now: Date.now,
      fetch,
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
    const host = url.host;
    return new Promise((resolve, reject) => {
      this.pending.push({
        host,
        start: () => {
          void this.fetchFeed(url, headers).finally(() => {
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
      const xml = await readText(response);
      if (!isFeed(xml)) return { kind: "failure", error: "This address no longer returns a feed.", retry: false };
      return {
        kind: "feed",
        xml,
        etag: response.headers.get("etag") ?? "",
        lastModified: response.headers.get("last-modified") ?? ""
      };
    } catch (error) {
      return { kind: "failure", error: requestError(error, signal), retry: true, retryAfter: null };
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

  private async refreshOne(subscription: StoredSubscription): Promise<void> {
    try {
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
