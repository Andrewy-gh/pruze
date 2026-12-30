import { randomBytes, createHash } from "node:crypto";
import { JSDOM } from "jsdom";
import type { Store } from "./store.js";
import { subscriptionId } from "./feed-model.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const source = (address: string) => "https://inbox.invalid/" + hash(address);

export function inbox(store: Store, title: string, folder: string) {
  const address = randomBytes(24).toString("hex") + "@inbox.invalid";
  const xmlUrl = source(address);
  const id = subscriptionId(xmlUrl);
  store.subscribe([{ id, xmlUrl, htmlUrl: "", title, folder, kind: "newsletter" }]);
  store.mailbox(id, hash(address));
  return { id, address };
}

/** Local decoded envelope only. Never fetch message resources or persist raw markup. */
export function deliver(store: Store, message: Record<string, unknown>) {
  const address = String(message.address || "").trim().toLowerCase();
  const id = subscriptionId(source(address));
  const sub = store.subscription(id);
  if (!sub || store.mailbox(id) !== hash(address)) return false;
  const author = String(message.from || "").trim();
  const date = new Date(String(message.date));
  const title = String(message.subject || "Newsletter");
  const html = String(message.html || "");
  if (!author || !Number.isFinite(date.valueOf()) || html.length > 500000) return false;
  const doc = new JSDOM(html).window.document;
  doc.querySelectorAll("script,style,template,svg,iframe,object,form,noscript,[hidden]").forEach(el => el.remove());
  const clean = doc.createElement("div");
  for (const a of doc.querySelectorAll("a[href]")) {
    const url = URL.parse(a.getAttribute("href")!);
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) continue;
    const link = doc.createElement("a");
    link.href = url.href;
    link.rel = "noreferrer noopener";
    link.textContent = a.textContent?.trim() || a.querySelector("img")?.alt.trim() || url.hostname;
    clean.append(link,doc.createElement("br"));
  }
  for (const node of doc.querySelectorAll("br,p,div,li,h1,h2,h3,tr")) node.after("\n");
  const lines = (doc.body.textContent || "").split("\n").map(line => line.trim()).filter(Boolean);
  if (!lines.length && !clean.childElementCount) return false;
  for (const line of [...lines].reverse()) {
    const p = doc.createElement("p");
    p.textContent = line;
    clean.prepend(p);
  }
  const contentHtml = clean.innerHTML;
  const key = hash(String(message.messageId || "").trim() || JSON.stringify([author,date,title,contentHtml]));
  const articleId = hash(id + ":" + key);
  if (store.article(articleId)) return true;
  store.saveArticles(sub,[{ id: articleId, subscriptionId: id, feedUrl: sub.xmlUrl, feedTitle: sub.title,
    folder: sub.folder, sourceIdKind: "feed_guid", sourceIdValue: key, title, author, link: "",
    summary: (lines.join(" ") || clean.textContent || title).slice(0,300), contentHtml, image: "", date: date.toISOString(),
    timestamp: date.valueOf(), fetchedAt: new Date().toISOString(), isBackfill: false }]);
  store.recordFetch(id,{});
  return true;
}
