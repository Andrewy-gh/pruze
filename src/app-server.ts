import { inbox, deliver } from "./newsletter.js";
import { preview, followSite, repairSite, alerts } from "./website.js";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { extractFullText, extractNewsletterIssue, ExtractionError } from "./full-text.js";
import { Favicons } from "./favicons.js";
import { parseActions } from "./actions.js";
import { discoverFeeds, type Refresher } from "./feed-fetcher.js";
import { exportOpml, parseSubscriptionsWithStats, subscriptionId } from "./feed-model.js";
import type { Store } from "./store.js";
import type { SyncAction } from "./types.js";

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".map": "application/json; charset=utf-8"
};
const pageAssets = new Set(["index.html", "styles.css"]);
const scriptAssets = new Set(["app.js", "api-client.js", "sources.js", "dialog-state.js"]);
const htmlCsp =
  "default-src 'self'; img-src 'self' https: http: data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const maxBodyBytes = 10 * 1024 * 1024;
const cookieName = "pruze_token";

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export interface AppOptions {
  store: Store;
  refresher: Refresher;
  /** Folder holding index.html, styles.css and dist/. */
  root: string;
  /** When set, every /api request must present it. */
  token?: string;
  extract?: (link: string) => Promise<string>;
  discover?: typeof discoverFeeds;
  extractIssue?: typeof extractNewsletterIssue;
}

const securityHeaders: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer"
};

function send(
  res: ServerResponse,
  status: number,
  body: string | Buffer,
  type = "text/plain; charset=utf-8",
  headers: Record<string, string> = {}
): void {
  res.writeHead(status, {
    ...securityHeaders,
    "content-type": type,
    "cache-control": "no-store",
    ...headers
  });
  res.end(body);
}

function isHttpsRequest(req: IncomingMessage): boolean {
  if ((req.socket as { encrypted?: boolean }).encrypted) return true;
  const forwarded = req.headers["x-forwarded-proto"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim().toLowerCase();
  return first === "https";
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  send(res, status, JSON.stringify(body), contentTypes[".map"]);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new HttpError(413, "The request is too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  // A JSON content type cannot be sent cross-origin without a preflight, which this server
  // never grants. That keeps other web pages from changing data through the browser.
  if (!req.headers["content-type"]?.startsWith("application/json")) {
    throw new HttpError(415, "Send JSON.");
  }
  try {
    const body: unknown = JSON.parse(await readBody(req));
    if (body && typeof body === "object") return body as Record<string, unknown>;
  } catch (error) {
    if (error instanceof HttpError) throw error;
  }
  throw new HttpError(400, "The request is not valid JSON.");
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optionalFolders(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || value.some((name) => !optionalText(name))) {
    throw new HttpError(400, "Expected a nonempty list of folder names.");
  }
  return [...new Set(value.map((name: string) => name.trim()))];
}

function matches(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function authCookieHeader(token: string, secure: boolean): string {
  return `${cookieName}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${secure ? "; Secure" : ""}`;
}

function authMethod(req: IncomingMessage, token: string): "bearer" | "cookie" | null {
  const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  if (matches(bearer || "", token)) return "bearer";
  const cookie = req.headers.cookie?.match(new RegExp(`(?:^|;\\s*)${cookieName}=([^;]+)`))?.[1];
  let fromCookie = "";
  try {
    fromCookie = decodeURIComponent(cookie || "");
  } catch {
    // A malformed cookie is the same as no cookie.
  }
  return matches(fromCookie, token) ? "cookie" : null;
}

export function createAppServer({ store, refresher, root, token, extract = extractFullText, extractIssue = extractNewsletterIssue, discover = discoverFeeds }: AppOptions): Server {
  const pending = new Map<string, Promise<void>>();
  const issues = new Map<string, ReturnType<typeof extractNewsletterIssue>>();
  async function load(id: string, link: string) {
    let html: string;
    try {
      html = await extract(link);
    } catch (error) {
      const failure = error instanceof ExtractionError ? error : new ExtractionError("fetch_failed");
      store.recordExtraction(id, link, { error: failure.code });
      throw failure;
    }
    if (!store.recordExtraction(id, link, { html })) throw new HttpError(409, "Article changed. Retry.");
  }

  const favicons = new Favicons();
  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const route = `${req.method} ${url.pathname}`;

    switch (route) {
      case "GET /api/sync": {
        const cursor = Number(url.searchParams.get("cursor")) || 0;
        const changes = store.sync(url.searchParams.get("epoch") || "", cursor);
        sendJson(res, 200, { ...changes, refreshing: refresher.isRefreshing });
        return;
      }

      case "POST /api/actions": {
        let parsed: ReturnType<typeof parseActions>;
        try {
          parsed = parseActions(await readJson(req));
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(400, error instanceof Error ? error.message : "Invalid actions.");
        }
        if (parsed.rejected.length) console.warn("Ignored invalid actions:", parsed.rejected);
        store.apply(parsed.actions);
        sendJson(res, 200, {
          applied: parsed.actions.length,
          rejected: parsed.rejected.length,
          rejectedIds: parsed.rejected.flatMap(({ id }) => (id ? [id] : []))
        });
        return;
      }

      case "POST /api/refresh": {
        const { feeds } = await readJson(req);
        if (Array.isArray(feeds)) refresher.retryInBackground(feeds.filter((id) => typeof id === "string"));
        else refresher.refreshInBackground();
        sendJson(res, 202, { refreshing: true });
        return;
      }

      case "GET /api/subscriptions":
        sendJson(res, 200, { subscriptions: store.subscriptions() });
        return;

      case "POST /api/subscriptions": {
        const body = await readJson(req);
        const xmlUrl = optionalText(body.xmlUrl);
        if (!xmlUrl || !/^https?:/i.test(xmlUrl) || !URL.canParse(xmlUrl)) {
          throw new HttpError(400, "A feed address is required.");
        }
        const id = subscriptionId(xmlUrl);
        const folders = optionalFolders(body.folders);
        const folder = folders?.[0] ?? optionalText(body.folder) ?? store.subscription(id)?.folder ?? "Uncategorized";
        store.subscribe([
          {
            id,
            xmlUrl,
            title: optionalText(body.title) || new URL(xmlUrl).hostname,
            folder,
            folders,
            htmlUrl: optionalText(body.htmlUrl) || ""
          }
        ]);
        const added = store.subscription(id);
        if (added) await refresher.refresh([added]);
        sendJson(res, 201, { subscription: store.subscription(id) });
        return;
      }

      case "GET /api/newsletters":
        sendJson(res, 200, store.subscriptions().flatMap(({id,title}) => {
          const mailbox = store.mailbox(id);
          return mailbox ? [{id, title, revoked: mailbox === "revoked"}] : [];
        }));
        return;

      case "POST /api/newsletters": {
        const body = await readJson(req);
        res.setHeader("Cache-Control", "no-store");
        if (body.revoke) {
          const id = String(body.revoke);
          if (!store.mailbox(id)) throw new HttpError(404, "Unknown inbox");
          store.mailbox(id, "revoked");
          sendJson(res, 200, { revoked: true });
        } else {
          sendJson(res, 201, inbox(store, optionalText(body.title) || "Newsletter", optionalText(body.folder) || "Newsletters"));
        }
        return;
      }

      case "POST /api/newsletters/deliver": {
        if (!deliver(store, await readJson(req))) throw new HttpError(422, "Delivery refused.");
        sendJson(res, 200, { accepted: true });
        return;
      }

      case "GET /api/website/alerts":
        sendJson(res, 200, alerts(store));
        return;

      case "POST /api/website": {
        const body = await readJson(req);
        const rule = { url: String(body.url), selector: String(body.selector || ""), monitor: body.monitor === true };
        try {
          const result = await preview(rule);
          if (body.follow === true) {
            const id = body.repair ? repairSite(store, String(body.repair), rule, result) : followSite(store, rule, result, optionalText(body.folder) || "Uncategorized");
            sendJson(res, 201, { id });
          } else sendJson(res, 200, result);
        } catch {
          throw new HttpError(422, "Cannot read this public page or selected area.");
        }
        return;
      }

      case "GET /api/discover": {
        const query = url.searchParams.get("url") || "";
        if (!query.trim()) throw new HttpError(400, "Enter a website or feed address.");
        try {
          sendJson(res, 200, { feeds: await discover(query) });
        } catch (error) {
          throw new HttpError(502, error instanceof Error ? error.message : "The site failed.");
        }
        return;
      }

      case "POST /api/folders/rename": {
        const body = await readJson(req);
        const from = optionalText(body.from);
        const to = optionalText(body.to);
        if (!from || !to) throw new HttpError(400, "Both folder names are required.");
        store.renameFolder(from, to);
        sendJson(res, 200, {});
        return;
      }

      case "POST /api/folders/delete": {
        const folder = optionalText((await readJson(req)).folder);
        if (!folder) throw new HttpError(400, "A folder name is required.");
        store.unsubscribeFolder(folder);
        sendJson(res, 200, {});
        return;
      }

      case "GET /api/version": {
        let meta: { commit?: string; builtAt?: string } = {};
        try {
          meta = JSON.parse(await readFile(join(root, "build-meta.json"), "utf8")) as {
            commit?: string;
            builtAt?: string;
          };
        } catch {
          // Local development runs without a build-meta.json release artifact.
        }
        sendJson(res, 200, {
          commit: meta.commit || process.env.PRUZE_BUILD_SHA || "dev",
          builtAt: meta.builtAt || null
        });
        return;
      }

      case "GET /api/opml": {
        const exported = exportOpml(store.subscriptions());
        send(res, 200, exported.opml, "application/xml; charset=utf-8", {
          "content-disposition": 'attachment; filename="subscriptions.opml"',
          "x-pruze-exported-subscriptions": String(exported.exported),
          "x-pruze-skipped-subscriptions": String(exported.skipped)
        });
        return;
      }

      case "POST /api/opml": {
        const { subscriptions: items, skippedSynthetic } = parseSubscriptionsWithStats(
          String((await readJson(req)).opml || "")
        );
        if (!items.length && !skippedSynthetic) {
          throw new HttpError(400, "No subscriptions were found in that file.");
        }
        const added = items.length ? store.subscribe(items) : 0;
        if (items.length) refresher.refreshInBackground();
        sendJson(res, 200, { added, found: items.length, skippedSynthetic });
        return;
      }

      case "GET /api/unread-counts":
        sendJson(res, 200, store.unreadCounts());
        return;

      case "GET /api/articles": {
        const folder = url.searchParams.get("folder");
        const all = store.subscriptions().filter((item) => folder === null || item.folders.includes(folder));
        const ids = url.searchParams.getAll("subscriptionId");
        const defaultLimit = folder === null ? 18 : all.length;
        const limit = Number.parseInt(url.searchParams.get("limit") || String(defaultLimit), 10);
        const requested = ids.length ? all.filter((item) => ids.includes(item.id)) : all.slice(0, limit);
        await refresher.refresh(requested);
        sendJson(res, 200, {
          articles: requested.flatMap((item) => store.articles(item.id)),
          errors: requested
            .map((item) => store.subscription(item.id))
            .filter((item) => item?.error)
            .map((item) => ({ subscriptionId: item?.id, title: item?.title, error: item?.error }))
        });
        return;
      }

      case "PATCH /api/reading-state": {
        const body = await readJson(req);
        const articleId = optionalText(body.articleId);
        if (!articleId || !store.article(articleId)) {
          throw new HttpError(400, "Known articleId is required.");
        }
        const base = { articleId, at: Date.now() };
        const actions: SyncAction[] = [];
        if (typeof body.isRead === "boolean") {
          actions.push({ ...base, id: randomUUID(), kind: "read", value: body.isRead });
        }
        if (typeof body.isSaved === "boolean") {
          actions.push({ ...base, id: randomUUID(), kind: "saved", value: body.isSaved });
        }
        store.apply(actions);
        const article = store.article(articleId);
        sendJson(res, 200, { state: article?.readingState, article });
        return;
      }

      case "GET /api/reading-history":
        sendJson(res, 200, { history: store.history() });
        return;
    }

    const icon = route.match(/^GET \/api\/subscriptions\/(\w+)\/favicon$/);
    if (icon) {
      const feed = store.subscription(icon[1]);
      if (!feed) throw new HttpError(404, "Subscription not found.");
      const result = await favicons.get(feed.htmlUrl || feed.xmlUrl);
      const status = result.status === "ok" ? 200 : result.status === "missing" ? 204 : 502;
      send(res, status, result.status === "ok" ? result.bytes : "", "application/octet-stream", {
        "x-content-type-options": "nosniff"
      });
      return;
    }

    const issue = route.match(/^POST \/api\/articles\/(\w+)\/newsletter-issue$/);
    if (issue) {
      const article = store.article(issue[1]);
      if (!article) throw new HttpError(404, "Article not found.");
      const subscription = store.subscription(article.subscriptionId);
      if (subscription?.kind !== "rss" || !article.link || article.link === subscription.xmlUrl ||
          article.link === subscription.htmlUrl) throw new HttpError(422, "Expected a public RSS issue.");
      const body = await readJson(req);
      if (Array.isArray(body) || Object.keys(body).length) throw new HttpError(400, "Expected an empty object.");
      const link = article.link;
      if (!issues.has(link)) {
        if (pending.size + issues.size >= 2) throw new HttpError(429, "Reader busy. Retry later.");
        issues.set(link, extractIssue(link).finally(() => issues.delete(link)));
      }
      try {
        const result = await issues.get(link);
        if (store.article(issue[1])?.link !== link) throw new HttpError(409, "Issue changed. Retry.");
        sendJson(res, 200, { link, ...result });
      } catch (error) {
        if (!(error instanceof ExtractionError)) throw error;
        sendJson(res, 422, { error: "Could not extract this issue.", code: error.code });
      }
      return;
    }

    const fullText = route.match(/^(GET|POST) \/api\/articles\/(\w+)\/full-text$/);
    if (fullText) {
      const [, method, id] = fullText;
      const article = store.article(id);
      if (!article) throw new HttpError(404, "Article not found.");
      const cached = store.fullText(id);
      if (method === "GET") {
        if (!cached) throw new HttpError(404, "No cached full text.");
        sendJson(res, 200, cached);
        return;
      }
      const body = await readJson(req);
      if (Array.isArray(body) || (body.force !== undefined && typeof body.force !== "boolean")) {
        throw new HttpError(400, "Expected an object with an optional boolean force.");
      }
      if (cached && !body.force) {
        sendJson(res, 200, cached);
        return;
      }
      if (!pending.has(id)) {
        if (pending.size + issues.size >= 2) throw new HttpError(429, "Reader busy. Retry later.");
        pending.set(id, load(id, article.link).finally(() => pending.delete(id)));
      }
      try {
        await pending.get(id);
        sendJson(res, 200, store.fullText(id));
      } catch (error) {
        if (!(error instanceof ExtractionError)) throw error;
        const status = error.code === "timeout" ? 504 : error.code === "fetch_failed" ? 502 : 422;
        sendJson(res, status, { error: "Could not extract this article.", code: error.code });
      }
      return;
    }

    const content = route.match(/^GET \/api\/articles\/(\w+)\/content$/);
    if (content) {
      const article = store.article(content[1]);
      if (!article) throw new HttpError(404, "Article not found.");
      sendJson(res, 200, { html: article.contentHtml });
      return;
    }

    const subscription = route.match(/^(PATCH|DELETE) \/api\/subscriptions\/(\w+)$/);
    if (subscription) {
      const [, method, id] = subscription;
      if (!store.subscription(id)) throw new HttpError(404, "Subscription not found.");
      if (method === "DELETE") {
        store.unsubscribe(id);
      } else {
        const body = await readJson(req);
        if (body.alwaysFetchFullText !== undefined && typeof body.alwaysFetchFullText !== "boolean") {
          throw new HttpError(400, "Expected a boolean alwaysFetchFullText.");
        }
        store.updateSubscription(id, {
          alwaysFetchFullText: body.alwaysFetchFullText,
          title: optionalText(body.title),
          folder: optionalText(body.folder),
          folders: optionalFolders(body.folders)
        });
      }
      sendJson(res, 200, {});
      return;
    }

    throw new HttpError(404, "Not found");
  }

  /** Serves the web client only, so the database and repository files stay private. */
  async function handleStatic(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const given = url.searchParams.get("token");
    if (token && given && matches(given, token)) {
      const cookie = authCookieHeader(token, isHttpsRequest(req));
      res.writeHead(303, { ...securityHeaders, location: "/", "set-cookie": cookie });
      res.end();
      return;
    }

    const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const isPage = pageAssets.has(name);
    const isScript = scriptAssets.has(name);
    if (!isPage && !isScript) throw new HttpError(404, "Not found");
    try {
      const file = await readFile(join(root, isScript ? "dist" : "", name));
      const extraHeaders: Record<string, string> =
        name === "index.html" ? { "content-security-policy": htmlCsp } : {};
      send(res, 200, file, contentTypes[extname(name)], extraHeaders);
    } catch {
      throw new HttpError(404, "Not found");
    }
  }

  return createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url || "/", "http://localhost");
        if (!url.pathname.startsWith("/api/")) {
          await handleStatic(req, res, url);
          return;
        }
        if (token) {
          const auth = authMethod(req, token);
          if (!auth) throw new HttpError(401, "The access token is missing or wrong.");
          if (auth === "cookie" && isHttpsRequest(req)) {
            res.setHeader("set-cookie", authCookieHeader(token, true));
          }
        }
        await handleApi(req, res, url);
      } catch (error) {
        if (res.headersSent) {
          res.destroy();
        } else if (error instanceof HttpError) {
          sendJson(res, error.status, { error: error.message });
        } else {
          console.error(error);
          sendJson(res, 500, { error: "The server failed to handle the request." });
        }
      }
    })();
  });
}
