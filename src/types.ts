export type SourceIdKind = "feed_guid" | "canonical_url" | "fingerprint";
export type SubscriptionKind = "rss" | "website" | "monitor" | "newsletter";

export interface Subscription {
  id: string;
  title: string;
  folder: string;
  folders?: string[];
  xmlUrl: string;
  htmlUrl: string;
  kind?: SubscriptionKind;
}

/** A subscription as the server keeps it, with fetch bookkeeping. */
export interface StoredSubscription extends Subscription {
  kind: SubscriptionKind;
  alwaysFetchFullText: boolean;
  folders: string[];
  /** Articles published before this moment are Backfill. */
  subscribedAt: number;
  etag: string;
  lastModified: string;
  fetchedAt: number;
  /** When the feed last answered properly, or zero for never. */
  updatedAt: number;
  error: string;
}

export interface Folder {
  title: string;
  feeds: Subscription[];
}

export interface NormalizedArticle {
  id: string;
  subscriptionId: string;
  feedUrl: string;
  feedTitle: string;
  folder: string;
  sourceIdKind: SourceIdKind;
  sourceIdValue: string;
  title: string;
  link: string;
  summary: string;
  author: string;
  contentHtml: string;
  image: string;
  date: string;
  timestamp: number;
  fetchedAt: string;
  isBackfill: boolean;
}

export interface ReadingState {
  userId: string;
  articleId: string;
  isRead?: boolean;
  isSaved?: boolean;
  readActionAt?: string;
  savedActionAt?: string;
  note?: string;
  noteActionAt?: string;
  highlights?: string[];
  highlightsActionAt?: string;
}

/** Hides matching articles. A phrase may start with `author:` or `site:`. */
/**
 * An intentional user action recorded on a device, possibly offline.
 * `at` is epoch milliseconds; conflicts resolve per field by the latest `at`.
 */
export type SyncAction =
  | { id: string; at: number; kind: "read" | "saved"; articleId: string; value: boolean }
  /** Undoes a bulk "mark read": the article is unread again, as if never touched. */
  | { id: string; at: number; kind: "readCleared"; articleId: string }
  | { id: string; at: number; kind: "note"; articleId: string; text: string }
  | { id: string; at: number; kind: "boardItem"; articleId: string; boardId: string; value: boolean }
  | { id: string; at: number; kind: "board"; boardId: string; title: string }
  | { id: string; at: number; kind: "boardDeleted"; boardId: string }
  | { id: string; at: number; kind: "highlights"; articleId: string; phrases: string[] }
  | { id: string; at: number; kind: "favorites"; phrases: string[] };

export interface Board {
  id: string;
  title: string;
}

/** Compact article shape for clients that keep a local copy. Content is fetched separately. */
export interface SyncArticle {
  id: string;
  subscriptionId: string;
  feedTitle: string;
  title: string;
  link: string;
  summary: string;
  author: string;
  image: string;
  /** Changes when the article text does, so clients know to download it again. */
  contentVersion: string;
  fullTextVersion: string | null;
  timestamp: number;
  isBackfill: boolean;
  isRead: boolean;
  isSaved: boolean;
  readAt: number;
  savedAt: number;
  note: string;
  highlights: string[];
  boardIds: string[];
}

export interface SyncResponse {
  /** Changes when the database is recreated, telling clients to start over. */
  epoch: string;
  cursor: number;
  /** True when `articles` is a fresh starting set rather than changes. */
  reset: boolean;
  refreshing: boolean;
  lastRefreshAt: number;
  subscriptions: Array<Subscription & { alwaysFetchFullText: boolean; folders: string[]; error: string; updatedAt: number }>;
  boards: Board[];
  /** Scopes pinned by the user, as `feed:id`, `folder:title` or `board:id`. */
  favorites: string[];
  articles: SyncArticle[];
}

export type ArticleWithState = NormalizedArticle & {
  folders: string[];
  isRead: boolean;
  isSaved: boolean;
  readingState: ReadingState | null;
};
