import { JSDOM } from "jsdom";

export type Rule = { url: string; selector: string; monitor: boolean };
export type Entry = { title: string; link: string; key?: string; body?: string; published?: string };

export const elementLabel = (node: Element) => (node.textContent || "").replace(/\s+/g, " ").trim();

export function createEntryCollector(baseUrl: string) {
  const entries = new Map<string, Entry>();
  function add(href: unknown, title: unknown, key?: string, body?: string, published?: string) {
    if (entries.size >= 100) return;
    if (!href && key && body) {
      entries.set(key, { key, published, link: "", title: String(title || body).slice(0, 300), body });
      return;
    }
    if (!href || typeof href !== "string") return;
    const url = URL.parse(href, baseUrl);
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return;
    entries.set(key || url.href, {
      key,
      body,
      published,
      link: url.href,
      title: String(title || url.pathname).slice(0, 300)
    });
  }
  return { entries, add };
}

type AddEntry = ReturnType<typeof createEntryCollector>["add"];

/** Parses JSON Feed documents (https://www.jsonfeed.org/). */
export function parseJsonFeed(raw: string, entries: Map<string, Entry>, add: AddEntry): void {
  const parsed = JSON.parse(raw) as { items?: Array<Record<string, unknown>> };
  for (const item of parsed.items || []) {
    if (!item || entries.size >= 100) break;
    let body = item.content_text;
    if (typeof body !== "string" && typeof item.content_html === "string") {
      const fragment = JSDOM.fragment(item.content_html);
      fragment.querySelectorAll("script,style,template").forEach((n) => n.remove());
      body = fragment.textContent;
    }
    const id = typeof item.id === "number" ? String(item.id) : item.id;
    const key = typeof id === "string" && id ? "json:" + id : undefined;
    const time = typeof item.date_published === "string" ? Date.parse(item.date_published) : NaN;
    const published = Number.isFinite(time) ? new Date(time).toISOString() : undefined;
    add(item.url || item.external_url, item.title, key, typeof body === "string" ? body : undefined, published);
  }
}

/** Parses JSON-LD structured article metadata and XML sitemap `<url><loc>` entries. */
export function parseStructuredMetadata(doc: Document, entries: Map<string, Entry>, add: AddEntry): void {
  for (const node of doc.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse(node.textContent || "") as Record<string, unknown>;
      const list = (data.itemListElement || data["@graph"] || [data]) as Array<Record<string, unknown>>;
      for (const item of list) {
        const value = (item.item || item) as Record<string, unknown>;
        const types = [value["@type"]].flat().filter((t): t is string => typeof t === "string");
        if (types.length && !types.some((t) => /(?:Article|Posting|Report|Story|Episode|VideoObject)$/i.test(t))) {
          continue;
        }
        add(value.url || item.url, value.headline || value.name);
      }
    } catch {
      /* Ignore malformed publisher metadata. */
    }
  }
  if (!entries.size) {
    for (const loc of doc.querySelectorAll("url > loc")) add(elementLabel(loc), "");
  }
}

/** Extracts article links from a selected page region or automatic main/article cards. */
export function parseHtmlArticleList(doc: Document, root: Element, hasSelector: boolean, add: AddEntry): void {
  const addLink = (a: Element | null) => {
    if (a && elementLabel(a)) add(URL.parse(a.getAttribute("href")!, doc.baseURI)?.href, elementLabel(a));
  };
  if (hasSelector) {
    root.querySelectorAll("a[href]").forEach(addLink);
    return;
  }
  for (const card of root.querySelectorAll("article, main li")) {
    if (card.closest("nav,[role=navigation]") || card.parentElement?.closest("article, main li")) continue;
    addLink(
      card.querySelector("h1 a[href],h2 a[href],h3 a[href],a[rel~=bookmark]") ||
        card.querySelector("a[href]:not([rel~=author],[rel~=tag])")
    );
  }
  for (const a of root.querySelectorAll("h2 a[href],h3 a[href]")) {
    if (!a.closest("article,main li,nav,[role=navigation]")) addLink(a);
  }
}
