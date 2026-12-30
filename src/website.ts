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

  if (json) {
    parseJsonFeed(text.toString(), entries, add);
  } else if (!rule.selector) {
    parseStructuredMetadata(doc, entries, add);
  }

  doc.querySelectorAll("script,style,noscript,template,iframe,svg,[hidden]").forEach((n) => n.remove());
  const { areas, root } = discoverAreas(doc, rule.selector);

  let fingerprint = "";
  if (rule.monitor) {
    entries.clear();
    const snapshot = extractMonitorSnapshot(root, Boolean(rule.selector));
    if (snapshot.body) {
      fingerprint = snapshot.fingerprint;
      add(rule.url, snapshot.body, undefined, snapshot.body);
    }
  } else if (root && !json) {
    parseHtmlArticleList(doc, root, Boolean(rule.selector), add);
  }

  return {
    entries: [...entries.values()],
    areas,
    fingerprint,
    title: doc.title || new URL(rule.url).hostname
  };
}

export async function preview(rule: Rule) {
  const page = await download(rule.url, AbortSignal.timeout(12000), undefined, undefined, true);
  return extractSite(page.bytes, { ...rule, url: page.url }, page.type);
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
      result.entries.map(({ title, link, key: identity, body }) => {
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
          contentHtml: body
            ? "<p>" + body.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "</p>"
            : "",
          image: "",
          date: now,
          timestamp: Date.now(),
          fetchedAt: now,
          isBackfill: false
        };
      })
    );
  }
  store.setSite(sub.id, { ...rule, failures: 0, fingerprint: result.fingerprint, version });
  store.recordFetch(sub.id, {});
}

export function followSite(store: Store, rule: Rule, result: ReturnType<typeof extractSite>, folder: string) {
  if (!result.entries.length) throw new Error("Choose an area with content.");
  const xmlUrl = "https://generated.invalid/" + digest(JSON.stringify(rule));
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
  if (!site || !sub || site.url !== rule.url || site.monitor !== rule.monitor) throw new Error("Unknown website");
  saveSite(store, sub, rule, page, true);
  return id;
}
