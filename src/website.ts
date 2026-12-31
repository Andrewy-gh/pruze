import { Worker } from "node:worker_threads";
import { accessIssue } from "./access.js";
import { JSDOM } from "jsdom";
import { download } from "./full-text.js";
import type { Store } from "./store.js";
import type { StoredSubscription } from "./types.js";
import { subscriptionId } from "./feed-model.js";
import { digest, discoverAreas, extractMonitorSnapshot } from "./website-areas.js";
import {
  createEntryCollector,
  parseHtmlArticleList,
  parseJsonFeed,
  parseStructuredMetadata,
  type Rule
} from "./website-parsers.js";

export type { Rule };

export function extractSite(text: string | Buffer, rule: Rule, type = "text/html") {
  const { entries, add } = createEntryCollector(rule.url);
  const json = text.toString().trimStart().startsWith("{");
  const doc = new JSDOM(json ? "" : text, {
    url: rule.url,
    contentType: /^text\/html\b/i.test(type) ? type : "text/html"
  }).window.document;
  if (doc.getElementsByTagName("*").length > 20000) throw new Error("Page too large.");
  if (accessIssue(doc)) throw new Error("Restricted page.");

  // HTML treats CDATA as comments. Read sitemap locations with XML semantics.
  let locations = doc;
  if (!json && text.includes("<![CDATA[") && doc.querySelector("sitemapindex, urlset")) {
    const xml = new doc.defaultView!.DOMParser().parseFromString(text.toString(), "application/xml");
    if (xml.documentElement.localName !== "parsererror") locations = xml;
  }
  if (json) {
    parseJsonFeed(text.toString(), entries, add, rule.url);
  } else if (!rule.selector) {
    parseStructuredMetadata(doc, add);
    if (!entries.size) {
      for (const loc of locations.querySelectorAll("url > loc")) add(loc.textContent.trim(), "");
    }
  }

  doc.querySelectorAll("script,style,noscript,template,iframe,svg,[hidden]").forEach((n) => n.remove());
  const { areas, root } = discoverAreas(doc, rule.selector);

  let fingerprint = "";
  if (rule.monitor) {
    entries.clear();
    const snapshot = extractMonitorSnapshot(root, Boolean(rule.selector));
    if (snapshot.fingerprint) {
      fingerprint = snapshot.fingerprint;
      add(rule.url, snapshot.body || "Selected text was cleared", undefined, snapshot.body);
    }
  } else if (root && !json) {
    parseHtmlArticleList(doc, root, Boolean(rule.selector), add);
  }

  const sitemaps: string[] = [];
  for (const loc of locations.querySelectorAll("sitemapindex > sitemap > loc")) {
    const href = loc.textContent.trim();
    if (!href) continue;
    const url = URL.parse(href, rule.url);
    if (url && /^https?:$/.test(url.protocol) && !url.username && !url.password) sitemaps.push(url.href);
    if (sitemaps.length === 100) break;
  }
  return {
    resolvedUrl: canonicalUrl(rule.url),
    sitemaps,
    entries: [...entries.values()],
    areas,
    fingerprint,
    title: doc.title || new URL(rule.url).hostname
  };
}

export async function preview(rule: Rule) {
  const page = await download(rule.url, AbortSignal.timeout(12000), undefined, undefined, true);
  return parseSitePage(page.bytes, { ...rule, url: page.url }, page.type);
}

// Bound publisher-controlled DOM work independently of the download deadline.
export async function parseSitePage(bytes: Buffer, rule: Rule, type: string, timeoutMs = 12000) {
  const worker = new Worker(new URL("./website-worker.js", import.meta.url), {
    workerData: { bytes, rule, type },
    resourceLimits: { maxOldGenerationSizeMb: 128 }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<ReturnType<typeof extractSite>>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Website processing timed out.")), timeoutMs);
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("Website processing stopped.")));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

export function saveSite(
  store: Store,
  sub: StoredSubscription,
  rule: Rule,
  result: ReturnType<typeof extractSite>,
  repairing = false
) {
  if (!result.entries.length) throw new Error("No matching articles or selected text.");
  const previous = store.site(sub.id);
  const changed = !repairing && result.fingerprint && previous?.fingerprint !== result.fingerprint;
  const version = (previous?.version || 0) + (changed ? 1 : 0);
  const now = new Date().toISOString();
  if (!rule.monitor || (previous && changed)) {
    store.saveArticles(
      sub,
      result.entries.map(({ title, link, key: identity, body, published, linksHtml = "" }) => {
        const key = rule.monitor ? "change:" + version : identity || link;
        return {
          id: digest(sub.id + ":" + key),
          subscriptionId: sub.id,
          feedUrl: sub.xmlUrl,
          feedTitle: sub.title,
          folder: sub.folder,
          sourceIdKind: "feed_guid",
          sourceIdValue: key,
          title,
          link,
          author: "",
          summary: body?.slice(0, 300) || title,
          contentHtml: (body
            ? "<p>" + body.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "</p>"
            : "") + linksHtml,
          image: "",
          date: published || now,
          timestamp: Date.parse(published || now),
          fetchedAt: now,
          isBackfill: false
        };
      })
    );
  }
  store.setSite(sub.id, { ...rule, resolvedUrl: result.resolvedUrl, failures: 0, fingerprint: result.fingerprint, version });
  store.recordFetch(sub.id, {});
}

function canonicalUrl(value: string) {
  const url = new URL(value);
  url.hash = "";
  return url.href;
}

function matchingSite(store: Store, rule: Rule, resolvedUrl?: string) {
  const url = canonicalUrl(rule.url);
  const sources = store.websiteSources(resolvedUrl !== undefined);
  let alias: typeof sources[number] | undefined;
  for (const sub of sources) {
    // Check all exact rules before falling back to an alias. Repair only checks exact rules.
    const current = store.site(sub.id);
    if (!current || current.selector !== rule.selector || current.monitor !== rule.monitor) continue;
    const original = canonicalUrl(current.url);
    if (original === url) return sub;
    if (!resolvedUrl) continue;
    const destination = current.resolvedUrl ?? original;
    const recovering = sub.deleted || sub.error;
    if (destination === resolvedUrl || (recovering && destination === url)) alias ??= sub;
  }
  return alias;
}

export function followSite(store: Store, rule: Rule, result: ReturnType<typeof extractSite>, folder: string) {
  if (!result.entries.length) throw new Error("Choose an area with content.");
  // Repair changes the selector, but keeps the original ID and its reading state.
  rule = { url: canonicalUrl(rule.url), selector: rule.selector, monitor: rule.monitor };
  const existing = matchingSite(store, rule, result.resolvedUrl);
  // Keep healthy refresh URLs. Re-following a failed or removed source can
  // recover it through the address that just completed a successful preview.
  if (existing && !existing.deleted && !existing.error) rule.url = store.site(existing.id)!.url;
  let xmlUrl = existing?.xmlUrl ?? "https://generated.invalid/" + digest(JSON.stringify(rule));
  // The original selector may now refer to a different section.
  while (!existing && store.site(subscriptionId(xmlUrl))) {
    xmlUrl = "https://generated.invalid/" + digest(xmlUrl);
  }
  const id = subscriptionId(xmlUrl);
  store.subscribe([{ id, title: result.title, xmlUrl, htmlUrl: rule.url, folder, kind: rule.monitor ? "monitor" : "website" }]);
  saveSite(store, store.subscription(id)!, rule, result);
  return id;
}

export function alerts(store: Store) {
  return store.subscriptions().flatMap(({ id, title, updatedAt }) => {
    const site = store.site(id);
    return site && (site.failures || 0) >= 2
      ? [{ id, title, updatedAt, url: site.url, monitor: site.monitor }]
      : [];
  });
}

export function repairSite(store: Store, id: string, rule: Rule, page: ReturnType<typeof extractSite>) {
  const site = store.site(id);
  const sub = store.subscription(id);
  if (!site || !sub || canonicalUrl(site.url) !== canonicalUrl(rule.url) || site.monitor !== rule.monitor) throw new Error("Unknown website");
  const other = matchingSite(store, rule);
  if (other && other.id !== id) throw new Error("Already following this area.");
  saveSite(store, sub, rule, page, true);
  return id;
}
