import { JSDOM } from "jsdom";

export type Rule = { url: string; selector: string; monitor: boolean };
export type Entry = { title: string; link: string; key?: string; body?: string; published?: string; linksHtml?: string };

export const elementLabel = (node: Element) => (node.textContent || "").replace(/\s+/g, " ").trim();

export function createEntryCollector(baseUrl: string) {
  const entries = new Map<string, Entry>();
  function add(href: unknown, title: unknown, key?: string, body?: string, published?: string, linksHtml?: string) {
    if (entries.size >= 100) return;
    if (!href && key && (body || linksHtml)) {
      entries.set(key, { key, published, linksHtml, link: "", title: String(title || body || "Linked story").slice(0, 300), body });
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
export function parseJsonFeed(raw: string, entries: Map<string, Entry>, add: AddEntry, baseUrl: string): void {
  const parsed = JSON.parse(raw) as { items?: Array<Record<string, unknown>> };
  for (const item of parsed.items || []) {
    if (!item || entries.size >= 100) break;
    let body = item.content_text;
    const permalink = item.url || item.external_url;
    let linksHtml = "";
    if (typeof item.content_html === "string" && (!permalink || typeof body !== "string")) {
      const fragment = JSDOM.fragment(item.content_html);
      fragment.querySelectorAll("script,style,template").forEach((n) => n.remove());
      if (typeof body !== "string") body = fragment.textContent;
      if (!permalink) {
        // Rebuild links so no publisher attributes, images or scripts enter the reader.
        for (const anchor of fragment.querySelectorAll("a[href]")) {
          const href = anchor.getAttribute("href")?.trim();
          const url = href && URL.parse(href, baseUrl);
          if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) continue;
          const link = fragment.ownerDocument.createElement("a");
          link.href = url.href;
          link.rel = "noreferrer noopener";
          link.textContent = anchor.textContent?.trim() || url.hostname;
          linksHtml += link.outerHTML + "<br>";
        }
      }
    }
    const id = typeof item.id === "number" ? String(item.id) : item.id;
    const key = typeof id === "string" && id ? "json:" + id : undefined;
    const time = typeof item.date_published === "string" ? Date.parse(item.date_published) : NaN;
    const published = Number.isFinite(time) ? new Date(time).toISOString() : undefined;
    add(permalink, item.title, key, typeof body === "string" ? body : undefined, published, linksHtml);
  }
}

/** Parses JSON-LD structured article metadata. */
export function parseStructuredMetadata(doc: Document, add: AddEntry): void {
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
}

/** Extracts article links from a selected page region or automatic main/article cards. */
export function parseHtmlArticleList(doc: Document, root: Element, hasSelector: boolean, add: AddEntry): void {
  const navigation = 'nav,[role=navigation],.pagination,.pager,[aria-label*="pagination" i]';
  const addLink = (a: Element) => {
    const href = a.getAttribute("href")?.trim();
    const title = elementLabel(a);
    if (!href || !title) return false;
    // Serials also use next/prev on their episode titles.
    if (!hasSelector && a.matches("[rel~=next i],[rel~=prev i]") &&
        !a.closest("article,h1,h2,h3") && !a.matches("[rel~=bookmark]")) return false;
    const url = URL.parse(href, doc.baseURI);
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return false;
    add(url.href, title);
    return true;
  };
  if (hasSelector) {
    root.querySelectorAll("a[href]").forEach(addLink);
    return;
  }
  for (const card of root.querySelectorAll("article, main li")) {
    if (card.closest(navigation) || card.parentElement?.closest("article, main li")) continue;
    for (const selector of ["h1 a[href],h2 a[href],h3 a[href],a[rel~=bookmark]", "a[href]:not([rel~=author],[rel~=tag])"]) {
      const found = Array.from(card.querySelectorAll(selector)).some(a => !a.closest(navigation) && addLink(a));
      if (found) break;
    }
  }
  for (const a of root.querySelectorAll("h2 a[href],h3 a[href]")) {
    if (!a.closest("article,main li," + navigation)) addLink(a);
  }
}
