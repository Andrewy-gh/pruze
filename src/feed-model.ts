import { createHash } from "node:crypto";
import type { NormalizedArticle, SourceIdKind, Subscription } from "./types.js";

interface ArticleIdentityInput {
  title: string;
  link: string;
  publishedAt: string;
}

export interface SourceIdentity {
  kind: SourceIdKind;
  value: string;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

const namedEntities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  bull: "•",
  euro: "€",
  oelig: "œ",
  OElig: "Œ",
  scaron: "š",
  Scaron: "Š",
  sbquo: "‚",
  bdquo: "„",
  lsaquo: "‹",
  rsaquo: "›",
  larr: "←",
  rarr: "→"
};

// Latin-1 names in code point order from U+00A0. Case matters: Auml is Ä and auml is ä.
"nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml"
  .split(" ")
  .forEach((name, index) => (namedEntities[name] ??= String.fromCodePoint(0xa0 + index)));

/** Decodes one level of escaping, so `&amp;lt;` becomes `&lt;` rather than `<`. */
export function decodeEntities(value: string): string {
  return `${value || ""}`.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, body: string) => {
    if (body[0] !== "#") return namedEntities[body] ?? namedEntities[body.toLowerCase()] ?? whole;
    const hex = body[1].toLowerCase() === "x";
    const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** Resolves an element's inner XML to its text value: CDATA is literal, anything else is escaped. */
function xmlValue(inner: string): string {
  if (!inner.includes("<![CDATA[")) return decodeEntities(inner);
  return inner
    .split(/(<!\[CDATA\[[\s\S]*?\]\]>)/)
    .map((part) =>
      part.startsWith("<![CDATA[") ? part.slice(9, part.endsWith("]]>") ? -3 : undefined) : decodeEntities(part)
    )
    .join("");
}

function textFromHtml(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<\/?[a-z][^>]*>/gi, " ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

function rawTagText(xml: string, name: string): string {
  const match = xml.match(new RegExp(`<${name}(\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, "i"));
  const inner = match?.[2] || "";
  // XHTML content is markup already. Decoding it would turn escaped code samples into tags.
  if (attrText(match?.[1] || "", "type").toLowerCase() === "xhtml") {
    return inner.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, text: string) => escapeXml(text)).trim();
  }
  return xmlValue(inner).trim();
}

function tagText(xml: string, name: string): string {
  return textFromHtml(rawTagText(xml, name));
}

function attrText(xml: string, name: string): string {
  const match = xml.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"));
  return decodeEntities(match?.[1] ?? match?.[2] ?? "").trim();
}

function blocks(xml: string, names: string[]): string[] {
  return names.flatMap((name) =>
    Array.from(xml.matchAll(new RegExp(`<${name}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${name}>`, "gi"))).map(
      (match) => match[0]
    )
  );
}

/** Drops elements a reader must never run or load. Clients still render without scripts. */
function readableHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|iframe|object|form|noscript|svg)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<\/?(script|style|iframe|object|embed|form|input|button|meta|link|base)\b[^>]*>/gi, "")
    .trim();
}

function atomLink(node: string): string {
  const links = Array.from(node.matchAll(/<link\b[^>]*>/gi)).map((match) => match[0]);
  const alternate = links.find((link) => /\brel=["']alternate["']/i.test(link));
  const withHref = alternate || links.find((link) => /\bhref=["'][^"']+["']/i.test(link));
  return withHref ? attrText(withHref, "href") : tagText(node, "link");
}

function canonicalUrl(value: string): string {
  if (!value) return "";

  try {
    const url = new URL(value);
    url.hash = "";
    return url.toString();
  } catch {
    return value.trim();
  }
}

/** Some publishers give addresses relative to their site. Other values are returned unchanged. */
function absoluteUrl(value: string, base: string): string {
  return value && URL.canParse(value, base) ? new URL(value, base).toString() : value;
}

/** YouTube puts a video's description here, as plain text unless it says otherwise. */
function mediaDescription(node: string): string {
  const text = rawTagText(node, "media:description");
  if (/<media:description\b[^>]*\btype=["']html["']/i.test(node)) return text;
  return text && `<p>${escapeXml(text).replace(/\r?\n/g, "<br>")}</p>`;
}

function pickImage(node: string): string {
  for (const [tag] of node.matchAll(/<media:thumbnail(?=[\s/>])(?:"[^"]*"|'[^']*'|[^>"'])*>/gi)) {
    const url = attrText(tag, "url");
    if (url) return url;
  }

  for (const [tag] of node.matchAll(/<media:content(?=[\s/>])(?:"[^"]*"|'[^']*'|[^>"'])*>/gi)) {
    const url = attrText(tag, "url");
    if (!url) continue;
    const type = attrText(tag, "type").toLowerCase();
    const medium = attrText(tag, "medium").toLowerCase();
    if (type.startsWith("image/") || medium === "image") return url;
    if (!type && !medium) {
      const path = URL.parse(url, "https://example.invalid")?.pathname || "";
      if (/\.(?:avif|apng|bmp|gif|heic|heif|ico|jpe?g|png|svg|tiff?|webp)$/i.test(path)) return url;
    }
  }

  for (const [tag] of node.matchAll(/<enclosure(?=[\s/>])(?:"[^"]*"|'[^']*'|[^>"'])*>/gi)) {
    const url = attrText(tag, "url");
    if (url && attrText(tag, "type").toLowerCase().startsWith("image/")) return url;
  }

  const html =
    rawTagText(node, "content:encoded") ||
    rawTagText(node, "content") ||
    rawTagText(node, "description") ||
    rawTagText(node, "summary");
  for (const [tag] of html.matchAll(/<img(?=[\s/>])(?:"[^"]*"|'[^']*'|[^>"'])*>/gi)) {
    const src = attrText(tag, "src");
    if (src) return src;
  }
  return "";
}

export function subscriptionId(xmlUrl: string): string {
  return `sub_${hash(xmlUrl)}`;
}

/** Reserved RFC 2606 `.invalid` hosts used for synthetic non-RSS subscriptions. */
export function isSyntheticSubscriptionUrl(xmlUrl: string): boolean {
  const parsed = URL.parse(xmlUrl);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  return host === "invalid" || host.endsWith(".invalid");
}

type ImportedSubscription = Subscription & { folders: string[] };

export function parseSubscriptionsWithStats(opml: string): {
  subscriptions: ImportedSubscription[];
  skippedSynthetic: number;
} {
  const subscriptions = new Map<string, ImportedSubscription>();
  const openOutlines: string[] = [];
  const tags = opml.matchAll(/<\/outline\s*>|<outline\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi);
  let skippedSynthetic = 0;

  for (const [tag] of tags) {
    if (tag.startsWith("</")) {
      openOutlines.pop();
      continue;
    }

    const title = attrText(tag, "title") || attrText(tag, "text");
    const xmlUrl = attrText(tag, "xmlUrl");
    const folder = openOutlines.filter(Boolean).at(-1) || "Uncategorized";
    if (!tag.endsWith("/>")) openOutlines.push(xmlUrl ? "" : title);
    if (!xmlUrl) continue;
    if (isSyntheticSubscriptionUrl(xmlUrl)) {
      skippedSynthetic++;
      continue;
    }

    const id = subscriptionId(xmlUrl);
    const existing = subscriptions.get(id);
    if (existing) {
      if (!existing.folders.includes(folder)) existing.folders.push(folder);
      continue;
    }
    subscriptions.set(id, {
      id,
      title: title || "Untitled feed",
      folder,
      folders: [folder],
      xmlUrl,
      htmlUrl: attrText(tag, "htmlUrl")
    });
  }

  return { subscriptions: [...subscriptions.values()], skippedSynthetic };
}

export function parseSubscriptions(opml: string): ImportedSubscription[] {
  return parseSubscriptionsWithStats(opml).subscriptions;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function exportOpml(subscriptions: Subscription[]): {
  opml: string;
  exported: number;
  skipped: number;
  skippedTitles: string[];
} {
  const exportable: Subscription[] = [];
  const skippedTitles: string[] = [];
  for (const subscription of subscriptions) {
    if ((subscription.kind && subscription.kind !== "rss") || isSyntheticSubscriptionUrl(subscription.xmlUrl)) {
      skippedTitles.push(subscription.title);
    } else {
      exportable.push(subscription);
    }
  }

  // A feed may prefer A before B while another prefers B before A. Reuse a
  // heading only when it follows the preceding membership of this feed.
  const primary = [...new Set(exportable.map((feed) => feed.folder))];
  const groups = primary.map((folder) => ({ folder, feeds: [] as Subscription[] }));
  for (const subscription of exportable) {
    let previous = -1;
    for (const folder of new Set(subscription.folders ?? [subscription.folder])) {
      let index = groups.findIndex((group, i) => i > previous && group.folder === folder);
      if (index < 0) index = groups.push({ folder, feeds: [] }) - 1;
      groups[index].feeds.push(subscription);
      previous = index;
    }
  }

  const body = groups.map(({ folder, feeds }) => {
    const name = escapeXml(folder);
    const lines = feeds.map((feed) => {
      const title = escapeXml(feed.title);
      return `            <outline type="rss" text="${title}" title="${title}" xmlUrl="${escapeXml(feed.xmlUrl)}" htmlUrl="${escapeXml(feed.htmlUrl)}"/>`;
    });
    return `        <outline text="${name}" title="${name}">\n${lines.join("\n")}\n        </outline>`;
  });

  const note = skippedTitles.length
    ? `\n    <!-- Omitted ${skippedTitles.length} non-RSS subscription(s) not representable in OPML -->`
    : "";
  const opml = `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="1.0">\n    <head><title>Subscriptions</title></head>${note}\n    <body>\n${body.join("\n")}\n    </body>\n</opml>\n`;
  return { opml, exported: exportable.length, skipped: skippedTitles.length, skippedTitles };
}

export function renderOpml(subscriptions: Subscription[]): string {
  return exportOpml(subscriptions).opml;
}

export function isFeed(xml: string): boolean {
  return /<(rss|feed|rdf:RDF)[\s>]/i.test(xml.slice(0, 5000));
}

/**
 * Some readers export YouTube playlists as the playlist's web page. YouTube publishes a feed for each,
 * so that is fetched instead. The subscription keeps the address it was followed by.
 */
export function feedAddress(address: string): string {
  if (!URL.canParse(address)) return address;
  const url = new URL(address);
  const playlist = url.searchParams.get("list");
  const isPlaylist = /^(www\.|m\.)?youtube\.com$/.test(url.hostname) && url.pathname === "/playlist";
  return isPlaylist && playlist
    ? `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(playlist)}`
    : address;
}

/** Title and home page a feed declares for itself, outside any article. */
export function describeFeed(xml: string): { title: string; htmlUrl: string } {
  const header = xml.split(/<(?:item|entry)[\s>]/i)[0];
  return { title: tagText(header, "title"), htmlUrl: atomLink(header) };
}

/** Feed addresses a web page advertises in its head. */
export function advertisedFeeds(html: string, pageUrl: string): string[] {
  return Array.from(html.matchAll(/<link\b[^>]*>/gi))
    .map((match) => match[0])
    .filter((tag) => /application\/(rss|atom)\+xml/i.test(attrText(tag, "type")))
    .map((tag) => attrText(tag, "href"))
    .filter((href) => href && URL.canParse(href, pageUrl))
    .map((href) => new URL(href, pageUrl).toString());
}

function preview(text: string): string {
  return text.length <= 400 ? text : `${text.slice(0, 400).replace(/\s+\S*$/, "")}…`;
}

/** Bound how many entries each feed document can contribute in one refresh. */
const feedArticleLimit = 100;

export function normalizeArticles(
  xml: string,
  subscription: Subscription,
  now = new Date()
): NormalizedArticle[] {
  const articleBlocks = blocks(xml, ["item", "entry"]).slice(0, feedArticleLimit);
  const seen = new Map<string, NormalizedArticle>();
  const site = absoluteUrl(describeFeed(xml).htmlUrl || subscription.htmlUrl, subscription.xmlUrl);
  const base = URL.canParse(site) ? site : subscription.xmlUrl;

  for (const node of articleBlocks) {
    const title = tagText(node, "title") || subscription.title;
    const sourceLink = canonicalUrl(atomLink(node));
    const link = absoluteUrl(sourceLink, base) || subscription.htmlUrl || subscription.xmlUrl;
    const rawSummary =
      rawTagText(node, "description") ||
      rawTagText(node, "summary") ||
      rawTagText(node, "content:encoded") ||
      rawTagText(node, "content") ||
      mediaDescription(node);
    const rawBody =
      rawTagText(node, "content:encoded") || rawTagText(node, "content") || rawSummary;
    const publishedAt =
      tagText(node, "pubDate") ||
      tagText(node, "published") ||
      tagText(node, "updated") ||
      tagText(node, "dc:date");
    // Identity uses the link as published, so resolving it does not make a second article.
    const sourceId = sourceIdentity(node, { title, link: sourceLink, publishedAt });
    const dedupeKey = `${subscription.id}::${sourceId.kind}::${sourceId.value}`;

    if (seen.has(dedupeKey)) continue;

    seen.set(dedupeKey, {
      id: `art_${hash(dedupeKey)}`,
      subscriptionId: subscription.id,
      feedUrl: subscription.xmlUrl,
      feedTitle: subscription.title,
      folder: subscription.folder,
      sourceIdKind: sourceId.kind,
      sourceIdValue: sourceId.value,
      title,
      link,
      summary: preview(textFromHtml(rawSummary)) || "Open the original story for the full article.",
      author: tagText(node, "dc:creator") || tagText(node, "name") || tagText(node, "author"),
      contentHtml: readableHtml(rawBody),
      image: absoluteUrl(pickImage(node), link),
      date: publishedAt,
      timestamp: new Date(publishedAt || 0).getTime() || 0,
      fetchedAt: now.toISOString(),
      isBackfill: false
    });
  }

  return [...seen.values()];
}

export function sourceIdentity(node: string, article: ArticleIdentityInput): SourceIdentity {
  const guid = tagText(node, "guid") || tagText(node, "id");
  if (guid) {
    return { kind: "feed_guid", value: guid };
  }

  if (article.link) {
    return { kind: "canonical_url", value: article.link };
  }

  return {
    kind: "fingerprint",
    value: hash(`${article.title}|${article.publishedAt || ""}`)
  };
}
