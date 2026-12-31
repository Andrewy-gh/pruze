import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  ArticleWithState,
  Board,
  NormalizedArticle,
  ReadingState,
  SourceIdKind,
  StoredSubscription,
  Subscription,
  SubscriptionKind,
  SyncAction,
  SyncArticle,
  SyncResponse
} from "./types.js";

const userId = "default";
/** Target starting set size. Kept articles and recent unread articles can exceed it. */
const initialArticleLimit = 3000;
const unreadWindowMs = 30 * 24 * 60 * 60 * 1000;

const schema = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    xml_url TEXT NOT NULL,
    html_url TEXT NOT NULL,
    subscribed_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    etag TEXT NOT NULL DEFAULT '',
    last_modified TEXT NOT NULL DEFAULT '',
    fetched_at INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'rss',
    source_config TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS subscription_folders (
    subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
    folder TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (subscription_id, folder),
    UNIQUE (subscription_id, position)
  );
  CREATE TABLE IF NOT EXISTS articles (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES subscriptions(id),
    source_id_kind TEXT NOT NULL,
    source_id_value TEXT NOT NULL,
    title TEXT NOT NULL,
    link TEXT NOT NULL,
    summary TEXT NOT NULL,
    author TEXT NOT NULL,
    content_html TEXT NOT NULL,
    image TEXT NOT NULL,
    date TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    fetched_at TEXT NOT NULL,
    is_backfill INTEGER NOT NULL,
    rev INTEGER NOT NULL,
    UNIQUE (subscription_id, source_id_kind, source_id_value)
  );
  CREATE INDEX IF NOT EXISTS articles_rev ON articles (rev);
  CREATE INDEX IF NOT EXISTS articles_time ON articles (subscription_id, timestamp DESC);
  CREATE TABLE IF NOT EXISTS full_text (
    article_id TEXT PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
    html TEXT, version TEXT, extracted_at INTEGER, attempted_at INTEGER NOT NULL, status TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS invalidate_full_text AFTER UPDATE OF link ON articles
    WHEN OLD.link <> NEW.link BEGIN DELETE FROM full_text WHERE article_id = NEW.id; END;
  CREATE TABLE IF NOT EXISTS reading_state (
    article_id TEXT PRIMARY KEY REFERENCES articles(id),
    is_read INTEGER, read_at INTEGER NOT NULL DEFAULT 0,
    is_saved INTEGER, saved_at INTEGER NOT NULL DEFAULT 0,
    note TEXT, note_at INTEGER NOT NULL DEFAULT 0,
    highlights TEXT, highlights_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS reading_history (
    id TEXT PRIMARY KEY,
    article_id TEXT NOT NULL,
    action TEXT NOT NULL,
    is_read INTEGER,
    is_saved INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS boards (
    id TEXT PRIMARY KEY, title TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0, action_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS board_items (
    board_id TEXT NOT NULL, article_id TEXT NOT NULL,
    present INTEGER NOT NULL, action_at INTEGER NOT NULL,
    PRIMARY KEY (board_id, article_id)
  );
  CREATE INDEX IF NOT EXISTS board_items_present_article ON board_items (article_id) WHERE present = 1;
`;

const folderColumns = `
  (SELECT json_group_array(folder ORDER BY position) FROM subscription_folders
    WHERE subscription_id = s.id) AS folders
`;

const articleColumns = `
  a.*, (SELECT version FROM full_text WHERE article_id = a.id) AS full_text_version, s.xml_url, s.title AS feed_title,
  r.article_id AS state_id, r.is_read, r.read_at, r.is_saved, r.saved_at, r.note, r.note_at,
  r.highlights, r.highlights_at,
  (SELECT json_group_array(i.board_id) FROM board_items i JOIN boards b ON b.id = i.board_id
    WHERE i.article_id = a.id AND i.present = 1 AND b.deleted = 0) AS board_ids
`;
const articleSource = `
  articles a JOIN subscriptions s ON s.id = a.subscription_id
  LEFT JOIN reading_state r ON r.article_id = a.id
`;

// Match countsAsUnread in FeedCore. In particular, a cleared read has readAt = 0 on the device.
const unreadCondition = `
  r.is_read IS NOT 1
  AND (a.is_backfill = 0 OR (r.is_read = 0 AND r.read_at > 0) OR r.saved_at > 0)
`;

// Select only IDs until the required set is deduplicated and any remaining space is filled.
const initialArticlesQuery = `
  WITH followed(id) AS MATERIALIZED (
    SELECT id FROM subscriptions WHERE deleted = 0
  ),
  required(id) AS MATERIALIZED (
    SELECT article_id FROM reading_state
    WHERE is_saved = 1 OR COALESCE(note, '') <> '' OR COALESCE(highlights, '[]') <> '[]'
    UNION
    SELECT i.article_id FROM board_items i JOIN boards b ON b.id = i.board_id
    WHERE i.present = 1 AND b.deleted = 0
    UNION
    SELECT a.id FROM articles a LEFT JOIN reading_state r ON r.article_id = a.id
    WHERE a.subscription_id IN (SELECT id FROM followed) AND ${unreadCondition}
      -- An article the user returned to unread waits however old it is.
      AND (a.timestamp >= ? OR (r.is_read = 0 AND r.read_at > 0))
  ),
  newest_other AS (
    SELECT a.id FROM articles a
    WHERE a.subscription_id IN (SELECT id FROM followed) AND a.id NOT IN (SELECT id FROM required)
    ORDER BY a.timestamp DESC, a.id
    LIMIT (SELECT MAX(0, ? - COUNT(*)) FROM required)
  )
  SELECT ${articleColumns} FROM ${articleSource}
  WHERE a.id IN (SELECT id FROM required UNION ALL SELECT id FROM newest_other)
`;

type Row = Record<string, unknown>;

function iso(at: unknown): string | undefined {
  return at ? new Date(Number(at)).toISOString() : undefined;
}

function membership(row: Row) {
  const folders = JSON.parse(String(row.folders)) as string[];
  return { folder: folders[0], folders };
}

function toSubscription(row: Row): StoredSubscription {
  return {
    id: String(row.id),
    title: String(row.title),
    ...membership(row),
    xmlUrl: String(row.xml_url),
    htmlUrl: String(row.html_url),
    kind: (row.kind as SubscriptionKind) || "rss",
    alwaysFetchFullText: row.always_fetch_full_text === 1,
    subscribedAt: Number(row.subscribed_at),
    etag: String(row.etag),
    lastModified: String(row.last_modified),
    fetchedAt: Number(row.fetched_at),
    updatedAt: Number(row.updated_at),
    error: String(row.error)
  };
}

function toArticle(row: Row): ArticleWithState {
  const state: ReadingState | null = row.state_id
    ? {
        userId,
        articleId: String(row.id),
        isRead: row.is_read === null ? undefined : row.is_read === 1,
        readActionAt: iso(row.read_at),
        isSaved: row.is_saved === null ? undefined : row.is_saved === 1,
        savedActionAt: iso(row.saved_at),
        note: row.note === null ? undefined : String(row.note),
        noteActionAt: iso(row.note_at),
        highlights: row.highlights === null ? undefined : (JSON.parse(String(row.highlights)) as string[]),
        highlightsActionAt: iso(row.highlights_at)
      }
    : null;

  return {
    id: String(row.id),
    subscriptionId: String(row.subscription_id),
    feedUrl: String(row.xml_url),
    feedTitle: String(row.feed_title),
    ...membership(row),
    sourceIdKind: row.source_id_kind as SourceIdKind,
    sourceIdValue: String(row.source_id_value),
    title: String(row.title),
    link: String(row.link),
    summary: String(row.summary),
    author: String(row.author),
    contentHtml: String(row.content_html),
    image: String(row.image),
    date: String(row.date),
    timestamp: Number(row.timestamp),
    fetchedAt: String(row.fetched_at),
    isBackfill: row.is_backfill === 1,
    isRead: row.is_read === 1,
    isSaved: row.is_saved === 1,
    readingState: state
  };
}

function toSyncArticle(row: Row): SyncArticle {
  return {
    id: String(row.id),
    subscriptionId: String(row.subscription_id),
    feedTitle: String(row.feed_title),
    title: String(row.title),
    link: String(row.link),
    summary: String(row.summary),
    author: String(row.author),
    image: String(row.image),
    fullTextVersion: row.full_text_version as string | null,
    contentVersion: createHash("sha256").update(String(row.content_html)).digest("hex").slice(0, 12),
    timestamp: Number(row.timestamp),
    isBackfill: row.is_backfill === 1,
    isRead: row.is_read === 1,
    isSaved: row.is_saved === 1,
    // A cleared read value keeps its action time for ordering, but the user never set one.
    readAt: row.is_read === null ? 0 : Number(row.read_at || 0),
    savedAt: Number(row.saved_at || 0),
    note: String(row.note || ""),
    highlights: JSON.parse(String(row.highlights || "[]")) as string[],
    boardIds: JSON.parse(String(row.board_ids)) as string[]
  };
}

export class Store {
  private readonly db: DatabaseSync;
  readonly epoch: string;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(schema);
    this.migrateSubscriptions();
    this.epoch = this.meta("epoch") || randomUUID();
    this.setMeta("epoch", this.epoch);
    this.repairYouTubeImages();
  }

  private migrateSubscriptions(): void {
    this.transaction(() => {
      const columns = this.db.prepare("PRAGMA table_info(subscriptions)").all().map((row) => row.name);
      if (!columns.includes("always_fetch_full_text")) {
        this.db.exec("ALTER TABLE subscriptions ADD COLUMN always_fetch_full_text INTEGER NOT NULL DEFAULT 0");
      }
      if (!columns.includes("updated_at")) {
        this.db.exec("ALTER TABLE subscriptions ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0");
        this.db.exec("UPDATE subscriptions SET updated_at = fetched_at WHERE error = ''");
      }
      if (columns.includes("folder")) {
        this.db.exec(`
          INSERT INTO subscription_folders (subscription_id, folder, position)
          SELECT id, folder, 0 FROM subscriptions;
          ALTER TABLE subscriptions DROP COLUMN folder;
        `);
      }
      if (!columns.includes("kind")) {
        this.db.exec("ALTER TABLE subscriptions ADD COLUMN kind TEXT NOT NULL DEFAULT 'rss'");
      }
      if (!columns.includes("source_config")) {
        this.db.exec("ALTER TABLE subscriptions ADD COLUMN source_config TEXT NOT NULL DEFAULT ''");
      }
      // Migrate legacy website:* and mailbox:* entries from meta into subscriptions.kind + source_config.
      const legacyMeta = this.db
        .prepare("SELECT key, value FROM meta WHERE key LIKE 'website:%' OR key LIKE 'mailbox:%'")
        .all() as Row[];
      for (const row of legacyMeta) {
        const key = String(row.key);
        const value = String(row.value);
        if (key.startsWith("website:")) {
          const id = key.slice("website:".length);
          let kind: SubscriptionKind = "website";
          try {
            const parsed = JSON.parse(value) as { monitor?: boolean };
            if (parsed.monitor) kind = "monitor";
          } catch {
            /* Keep website kind if config is malformed. */
          }
          this.db
            .prepare("UPDATE subscriptions SET kind = ?, source_config = ? WHERE id = ? AND source_config = ''")
            .run(kind, value, id);
          this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
        } else if (key.startsWith("mailbox:")) {
          const id = key.slice("mailbox:".length);
          this.db
            .prepare("UPDATE subscriptions SET kind = 'newsletter', source_config = ? WHERE id = ? AND source_config = ''")
            .run(value, id);
          this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
        }
      }
    });
  }

  close(): void {
    this.db.close();
  }

  site(id: string): (import("./website-parsers.js").Rule & { resolvedUrl?: string; fingerprint: string; version: number; failures?: number }) | null {
    const row = this.db
      .prepare("SELECT kind, source_config FROM subscriptions WHERE id = ?")
      .get(id) as Row | undefined;
    if (!row || (row.kind !== "website" && row.kind !== "monitor") || !row.source_config) return null;
    return JSON.parse(String(row.source_config)) as import("./website-parsers.js").Rule & {
      resolvedUrl?: string;
      fingerprint: string;
      version: number;
      failures?: number;
    };
  }

  setSite(id: string, value: NonNullable<ReturnType<Store["site"]>>) {
    const kind: SubscriptionKind = value.monitor ? "monitor" : "website";
    this.db
      .prepare("UPDATE subscriptions SET kind = ?, source_config = ?, html_url = ? WHERE id = ?")
      .run(kind, JSON.stringify(value), value.url, id);
  }

  private meta(key: string): string {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as Row | undefined;
    return row ? String(row.value) : "";
  }

  private setMeta(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO meta VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  private get rev(): number {
    return Number(this.meta("rev") || 0);
  }

  private nextRev(): number {
    const rev = this.rev + 1;
    this.setMeta("rev", String(rev));
    return rev;
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  get lastRefreshAt(): number {
    return Number(this.meta("lastRefreshAt") || 0);
  }

  set lastRefreshAt(at: number) {
    this.setMeta("lastRefreshAt", String(at));
  }

  // Subscriptions

  get isEmpty(): boolean {
    return !this.db.prepare("SELECT 1 FROM subscriptions LIMIT 1").get();
  }

  subscriptions(): StoredSubscription[] {
    return (
      this.db.prepare(`SELECT s.*, ${folderColumns} FROM subscriptions s WHERE deleted = 0 ORDER BY s.rowid`).all() as Row[]
    ).map(toSubscription);
  }

  // Prefer active rules, then allow a re-follow to restore a deleted site's history.
  websiteSources(includeDeleted: boolean) {
    return this.db.prepare(
      `SELECT id, xml_url AS xmlUrl, deleted, error FROM subscriptions
       WHERE kind IN ('website', 'monitor') AND (deleted = 0 OR ?)
       ORDER BY deleted, rowid`
    ).all(Number(includeDeleted)) as { id: string; xmlUrl: string; deleted: number; error: string }[];
  }

  subscription(id: string): StoredSubscription | null {
    const row = this.db
      .prepare(`SELECT s.*, ${folderColumns} FROM subscriptions s WHERE id = ? AND deleted = 0`)
      .get(id) as Row | undefined;
    return row ? toSubscription(row) : null;
  }

  /** Called inside the subscription edit transaction. */
  private replaceFolders(id: string, names: string[]): void {
    if (!names.length || names.some((name) => !name.trim())) throw new Error("A folder is required.");
    this.db.prepare("DELETE FROM subscription_folders WHERE subscription_id = ?").run(id);
    const insert = this.db.prepare(
      "INSERT INTO subscription_folders (subscription_id, folder, position) VALUES (?, ?, ?)"
    );
    [...new Set(names)].forEach((name, index) => insert.run(id, name, index));
  }

  /** Merge memberships, counting only newly followed subscriptions. */
  subscribe(items: Subscription[], subscribedAt = Date.now()): number {
    return this.transaction(() => {
      let added = 0;
      for (const item of items) {
        const existing = this.db
          .prepare(`SELECT deleted, ${folderColumns} FROM subscriptions s WHERE id = ?`)
          .get(item.id) as Row | undefined;
        const names = item.folders ?? [item.folder];
        if (existing?.deleted === 0) {
          const current = membership(existing).folders;
          const extra = names.filter((name) => !current.includes(name));
          if (extra.length) this.replaceFolders(item.id, [...current, ...extra]);
          continue;
        }
        added += 1;
        this.db
          .prepare(
            `INSERT INTO subscriptions (id, title, xml_url, html_url, subscribed_at, kind)
             VALUES (?, ?, ?, ?, ?, COALESCE(?, 'rss'))
             ON CONFLICT (id) DO UPDATE SET title = excluded.title,
               html_url = excluded.html_url, subscribed_at = excluded.subscribed_at,
               kind = COALESCE(?, subscriptions.kind),
               deleted = 0, etag = '', last_modified = '', fetched_at = 0, updated_at = 0, error = ''`
          )
          .run(item.id, item.title, item.xmlUrl, item.htmlUrl, subscribedAt, item.kind ?? null, item.kind ?? null);
        this.replaceFolders(item.id, names);
        // Devices dropped these articles when the feed was unfollowed, so send them again.
        if (existing) {
          this.db
            .prepare("UPDATE articles SET rev = ? WHERE subscription_id = ?")
            .run(this.nextRev(), item.id);
        }
      }
      return added;
    });
  }

  updateSubscription(id: string, changes: { alwaysFetchFullText?: boolean; title?: string; folder?: string; folders?: string[] }): void {
    this.transaction(() => {
      const current = this.subscription(id);
      if (!current) return;
      if (changes.alwaysFetchFullText !== undefined) {
        this.db.prepare("UPDATE subscriptions SET always_fetch_full_text = ? WHERE id = ?")
          .run(Number(changes.alwaysFetchFullText), id);
      }
      if (changes.title) this.db.prepare("UPDATE subscriptions SET title = ? WHERE id = ?").run(changes.title, id);
      if (changes.folders) this.replaceFolders(id, changes.folders);
      else if (changes.folder) this.replaceFolders(id, [changes.folder, ...current.folders.slice(1)]);
    });
  }

  renameFolder(from: string, to: string): void {
    this.transaction(() => {
      for (const { id, folders } of this.subscriptions()) {
        if (folders.includes(from)) this.replaceFolders(id, folders.map((name) => name === from ? to : name));
      }
      // Favorites refer to folders by title.
      const favorites = this.favorites().map((key) =>
        key === `folder:${from}` ? `folder:${to}` : key
      );
      this.setMeta("favorites", JSON.stringify([...new Set(favorites)]));
    });
  }

  mailbox(id: string, digest?: string) {
    if (digest !== undefined) {
      this.db
        .prepare("UPDATE subscriptions SET kind = 'newsletter', source_config = ? WHERE id = ?")
        .run(digest, id);
    }
    const row = this.db
      .prepare("SELECT kind, source_config FROM subscriptions WHERE id = ?")
      .get(id) as Row | undefined;
    return row && row.kind === "newsletter" ? String(row.source_config || "") : "";
  }

  unsubscribe(id: string): void {
    if (this.mailbox(id)) this.mailbox(id, "revoked");
    this.db.prepare("UPDATE subscriptions SET deleted = 1 WHERE id = ?").run(id);
  }

  unsubscribeFolder(folder: string): void {
    this.transaction(() => {
      for (const { id, folders } of this.subscriptions()) {
        if (!folders.includes(folder)) continue;
        if (folders.length === 1) this.unsubscribe(id);
        else this.replaceFolders(id, folders.filter((name) => name !== folder));
      }
      this.setMeta("favorites", JSON.stringify(this.favorites().filter((key) => key !== `folder:${folder}`)));
    });
  }

  recordFetch(id: string, result: { etag?: string; lastModified?: string; error?: string }): void {
    this.db
      .prepare(
        `UPDATE subscriptions SET fetched_at = ?1, error = ?2, etag = COALESCE(?3, etag),
           last_modified = COALESCE(?4, last_modified),
           updated_at = CASE ?2 WHEN '' THEN ?1 ELSE updated_at END WHERE id = ?5`
      )
      .run(
        Date.now(),
        result.error ?? "",
        result.etag ?? null,
        result.lastModified ?? null,
        id
      );
  }

  // Articles

  private repairYouTubeImages(): void {
    this.transaction(() => {
      const candidates = this.db.prepare("SELECT id, image FROM articles WHERE image LIKE '%/v/%'");
      const update = this.db.prepare("UPDATE articles SET image = ?, rev = ? WHERE id = ?");
      let rev: number | undefined;
      for (const row of candidates.all()) {
        const url = URL.parse(String(row.image));
        if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) continue;
        if (url.host !== "youtube.com" && url.host !== "www.youtube.com") continue;
        const videoId = url.pathname.match(/^\/v\/([A-Za-z0-9_-]{11})$/)?.[1];
        if (!videoId) continue;
        rev ??= this.nextRev();
        update.run(`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, rev, String(row.id));
      }
    });
  }

  saveArticles(subscription: StoredSubscription, incoming: NormalizedArticle[]): void {
    this.transaction(() => {
      const now = Date.now();
      const firstFetch = !this.db
        .prepare("SELECT 1 FROM articles WHERE subscription_id = ? LIMIT 1")
        .get(subscription.id);
      const rev = this.nextRev();
      const insert = this.db.prepare(
        `INSERT INTO articles (id, subscription_id, source_id_kind, source_id_value, title, link,
           summary, author, content_html, image, date, timestamp, fetched_at, is_backfill, rev)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET title = excluded.title, link = excluded.link,
           summary = excluded.summary, author = excluded.author,
           content_html = excluded.content_html, image = excluded.image, rev = excluded.rev
         WHERE title <> excluded.title OR link <> excluded.link OR summary <> excluded.summary
           OR content_html <> excluded.content_html OR image <> excluded.image`
      );

      for (const article of incoming) {
        // An undated article is new only if it appeared after the first fetch.
        // A future date is clamped so it cannot sit on top of every list.
        const timestamp = article.timestamp
          ? Math.min(article.timestamp, now)
          : firstFetch
            ? 0
            : now;
        insert.run(
          article.id,
          subscription.id,
          article.sourceIdKind,
          article.sourceIdValue,
          article.title,
          article.link,
          article.summary,
          article.author,
          article.contentHtml,
          article.image,
          article.date,
          timestamp,
          article.fetchedAt,
          timestamp < subscription.subscribedAt ? 1 : 0,
          rev
        );
      }
    });
  }

  articles(subscriptionId: string, limit = 50): ArticleWithState[] {
    return (
      this.db
        .prepare(
          `SELECT ${articleColumns}, ${folderColumns} FROM ${articleSource}
           WHERE a.subscription_id = ? ORDER BY a.timestamp DESC LIMIT ?`
        )
        .all(subscriptionId, limit) as Row[]
    ).map(toArticle);
  }

  fullText(id: string) {
    const row = this.db.prepare("SELECT * FROM full_text WHERE article_id = ?").get(id);
    if (!row?.html) return null;
    return { html: String(row.html), version: String(row.version), extractedAt: Number(row.extracted_at) };
  }

  recordExtraction(id: string, link: string, result: { html: string } | { error: string }): boolean {
    return this.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM articles WHERE id = ? AND link = ?").get(id, link)) return false;
      const now = Date.now();
      if ("error" in result) {
        this.db.prepare(`INSERT INTO full_text(article_id, attempted_at, status) VALUES (?, ?, ?)
          ON CONFLICT(article_id) DO UPDATE SET attempted_at = excluded.attempted_at, status = excluded.status`)
          .run(id, now, result.error);
      } else {
        const version = createHash("sha256").update(result.html).digest("hex");
        this.db.prepare(`INSERT OR REPLACE INTO full_text(article_id, html, version, extracted_at, attempted_at, status)
          VALUES (?, ?, ?, ?, ?, 'ok')`).run(id, result.html, version, now, now);
        this.db.prepare("UPDATE articles SET rev = ? WHERE id = ?").run(this.nextRev(), id);
      }
      return true;
    });
  }

  article(id: string): ArticleWithState | null {
    const row = this.db
      .prepare(`SELECT ${articleColumns}, ${folderColumns} FROM ${articleSource} WHERE a.id = ?`)
      .get(id) as Row | undefined;
    return row ? toArticle(row) : null;
  }

  unreadCounts(now = Date.now()): { total: number; folders: Record<string, number> } {
    // Count before expanding memberships, so each article contributes once globally.
    const counts = this.db.prepare(`
      SELECT a.subscription_id, COUNT(*) AS unread
      FROM articles a LEFT JOIN reading_state r ON r.article_id = a.id
      WHERE ${unreadCondition}
        AND (a.timestamp >= ? OR (r.is_read = 0 AND r.read_at > 0)
          OR 'feed:' || a.subscription_id IN (SELECT value FROM json_each(?)))
      GROUP BY a.subscription_id
    `).all(now - unreadWindowMs, JSON.stringify(this.favorites()));
    const byFeed = new Map(counts.map((row) => [String(row.subscription_id), Number(row.unread)]));
    const byFolder = new Map<string, number>();
    let total = 0;
    for (const { id, folders } of this.subscriptions()) {
      const count = byFeed.get(id) ?? 0;
      total += count;
      for (const name of folders) byFolder.set(name, (byFolder.get(name) ?? 0) + count);
    }
    return { total, folders: Object.fromEntries(byFolder) };
  }

  history(limit = 500): Row[] {
    return (
      this.db
        .prepare("SELECT * FROM reading_history ORDER BY created_at DESC, rowid DESC LIMIT ?")
        .all(limit) as Row[]
    ).map((row) => ({
      id: row.id,
      userId,
      articleId: row.article_id,
      action: row.action,
      isRead: row.is_read === null ? undefined : row.is_read === 1,
      isSaved: row.is_saved === null ? undefined : row.is_saved === 1,
      createdAt: iso(row.created_at)
    }));
  }

  // User actions

  /**
   * Applies actions in any order and any number of times with the same result:
   * each field keeps the value with the latest action time.
   */
  apply(actions: SyncAction[]): void {
    this.transaction(() => {
      const rev = this.nextRev();
      const now = Date.now();
      for (const action of actions) this.applyOne({ ...action, at: Math.min(action.at, now) }, rev);
    });
  }

  private applyOne(action: SyncAction, rev: number): void {
    const { at } = action;
    switch (action.kind) {
      case "read":
      case "readCleared":
      case "saved": {
        const column = action.kind === "saved" ? "saved" : "read";
        const value = action.kind === "readCleared" ? null : action.value ? 1 : 0;
        if (!this.setState(action.articleId, `is_${column}`, `${column}_at`, value, at, rev)) return;
        this.db
          .prepare(
            `INSERT OR IGNORE INTO reading_history (id, article_id, action, is_read, is_saved, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(
            action.id,
            action.articleId,
            action.kind,
            action.kind === "read" ? value : null,
            action.kind === "saved" ? value : null,
            at
          );
        return;
      }
      case "note":
        this.setState(action.articleId, "note", "note_at", action.text, at, rev);
        return;
      case "boardItem":
        if (!this.article(action.articleId)) return;
        this.db
          .prepare(
            `INSERT INTO board_items VALUES (?, ?, ?, ?)
             ON CONFLICT DO UPDATE SET present = excluded.present, action_at = excluded.action_at
             WHERE excluded.action_at >= action_at`
          )
          .run(action.boardId, action.articleId, action.value ? 1 : 0, at);
        this.db.prepare("UPDATE articles SET rev = ? WHERE id = ?").run(rev, action.articleId);
        return;
      case "board":
      case "boardDeleted":
        this.db
          .prepare(
            `INSERT INTO boards (id, title, deleted, action_at) VALUES (?, ?, ?, ?)
             ON CONFLICT DO UPDATE SET deleted = excluded.deleted, action_at = excluded.action_at,
               title = CASE excluded.deleted WHEN 1 THEN title ELSE excluded.title END
             WHERE excluded.action_at >= action_at`
          )
          .run(
            action.boardId,
            action.kind === "board" ? action.title : "",
            action.kind === "board" ? 0 : 1,
            at
          );
        this.db
          .prepare(
            "UPDATE articles SET rev = ? WHERE id IN (SELECT article_id FROM board_items WHERE board_id = ?)"
          )
          .run(rev, action.boardId);
        return;
      case "highlights":
        this.setState(
          action.articleId,
          "highlights",
          "highlights_at",
          JSON.stringify(action.phrases),
          at,
          rev
        );
        return;
      case "favorites":
        this.setFavorites(action.phrases, at);
    }
  }

  private favorites(): string[] {
    return JSON.parse(this.meta("favorites") || "[]") as string[];
  }

  private setFavorites(value: string[], at: number): void {
    if (at < Number(this.meta("favoritesAt") || 0)) return;
    this.setMeta("favorites", JSON.stringify(value));
    this.setMeta("favoritesAt", String(at));
  }

  /** Returns false when the article is unknown or a later action already set the field. */
  private setState(
    articleId: string,
    column: string,
    timeColumn: string,
    value: string | number | null,
    at: number,
    rev: number
  ): boolean {
    if (!this.db.prepare("SELECT 1 FROM articles WHERE id = ?").get(articleId)) return false;
    const { changes } = this.db
      .prepare(
        `INSERT INTO reading_state (article_id, ${column}, ${timeColumn}) VALUES (?, ?, ?)
         ON CONFLICT DO UPDATE SET ${column} = excluded.${column}, ${timeColumn} = excluded.${timeColumn}
         WHERE excluded.${timeColumn} >= ${timeColumn}`
      )
      .run(articleId, value, at);
    if (!changes) return false;
    this.db.prepare("UPDATE articles SET rev = ? WHERE id = ?").run(rev, articleId);
    return true;
  }

  // Sync

  sync(epoch: string, cursor: number): Omit<SyncResponse, "refreshing"> {
    const reset = epoch !== this.epoch || cursor <= 0 || cursor > this.rev;
    const rows = reset
      ? this.db
          .prepare(initialArticlesQuery)
          .all(Date.now() - unreadWindowMs, initialArticleLimit)
      : // Changes include articles that are no longer followed or kept, so that every device
        // learns to drop them.
        this.db
          .prepare(`SELECT ${articleColumns} FROM ${articleSource} WHERE a.rev > ?`)
          .all(cursor);

    return {
      epoch: this.epoch,
      cursor: this.rev,
      reset,
      lastRefreshAt: this.lastRefreshAt,
      subscriptions: this.subscriptions().map(({ id, title, folder, folders, xmlUrl, htmlUrl, error, updatedAt, alwaysFetchFullText, kind }) => ({
        kind,
        alwaysFetchFullText,
        id,
        title,
        folder,
        folders,
        xmlUrl,
        htmlUrl,
        error,
        updatedAt
      })),
      boards: this.db
        .prepare("SELECT id, title FROM boards WHERE deleted = 0 ORDER BY title COLLATE NOCASE")
        .all() as unknown as Board[],
      favorites: this.favorites(),
      articles: (rows as Row[]).map(toSyncArticle)
    };
  }
}
