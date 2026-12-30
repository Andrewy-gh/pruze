import { refreshAlerts } from "./sources.js";
import { fetchArticles, patchReadingState, type ReadingStateChange } from "./api-client.js";
import type { ArticleWithState, Folder, Subscription } from "./types.js";

type ActiveFolder = "today" | "all" | "saved" | string;

type Article = ArticleWithState;

interface AppState {
  folders: Folder[];
  feeds: Subscription[];
  entries: Article[];
  errors: string[];
  activeFolder: ActiveFolder;
  activeFeed: string | null;
  activeArticle: string | null;
  loading: boolean;
  query: string;
  scopeLimits: Map<string, number>;
}

function getElement<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing element: ${selector}`);
  return element;
}

const state: AppState = {
  folders: [],
  feeds: [],
  entries: [],
  errors: [],
  activeFolder: "today",
  activeFeed: null,
  activeArticle: null,
  loading: false,
  query: "",
  scopeLimits: new Map()
};

const elements = {
  folderList: getElement<HTMLElement>("#folderList"),
  feedList: getElement<HTMLElement>("#feedList"),
  articleList: getElement<HTMLElement>("#articleList"),
  articlePanel: getElement<HTMLElement>("#articlePanel"),
  searchInput: getElement<HTMLInputElement>("#searchInput"),
  refreshButton: getElement<HTMLButtonElement>("#refreshButton"),
  loadMoreButton: getElement<HTMLButtonElement>("#loadMoreButton"),
  markReadButton: getElement<HTMLButtonElement>("#markReadButton"),
  viewTitle: getElement<HTMLElement>("#viewTitle"),
  contextLabel: getElement<HTMLElement>("#contextLabel"),
  streamTitle: getElement<HTMLElement>("#streamTitle"),
  loadStatus: getElement<HTMLElement>("#loadStatus"),
  sourceCount: getElement<HTMLElement>("#sourceCount"),
  todayCount: getElement<HTMLElement>("#todayCount"),
  allCount: getElement<HTMLElement>("#allCount"),
  savedCount: getElement<HTMLElement>("#savedCount")
};

function initials(name: string): string {
  return (name || "RSS")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();
}

function timeAgo(dateValue: string): string {
  if (!dateValue) return "Undated";
  const date = new Date(dateValue);
  if (Number.isNaN(date.getTime())) return "Undated";

  const seconds = Math.max(1, Math.floor((Date.now() - date.getTime()) / 1000));
  const units: Array<[string, number]> = [
    ["year", 31536000],
    ["month", 2592000],
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60]
  ];
  const unit = units.find(([, size]) => seconds >= size);

  if (!unit) return "Now";

  const amount = Math.floor(seconds / unit[1]);
  return `${amount} ${unit[0]}${amount === 1 ? "" : "s"} ago`;
}

function visibleFeeds(): Subscription[] {
  if (state.activeFeed) {
    return state.feeds.filter((feed) => feed.xmlUrl === state.activeFeed);
  }

  if (state.activeFolder === "all" || state.activeFolder === "today") {
    return state.feeds;
  }

  if (state.activeFolder === "saved") {
    const feedNames = new Set(
      state.entries
        .filter((entry) => entry.isSaved)
        .map((entry) => entry.feedUrl)
    );
    return state.feeds.filter((feed) => feedNames.has(feed.xmlUrl));
  }

  return state.feeds.filter((feed) => (feed.folders ?? [feed.folder]).includes(state.activeFolder));
}

function scopeKey(): string {
  return state.activeFeed || state.activeFolder;
}

function sourceLimit(): number {
  if (state.activeFeed) return 1;
  return state.scopeLimits.get(scopeKey()) || 18;
}

function feedsToLoad(): Subscription[] {
  return visibleFeeds().slice(0, sourceLimit());
}

function visibleArticles(): Article[] {
  const query = state.query.toLowerCase();
  const feedUrls = new Set(visibleFeeds().map((feed) => feed.xmlUrl));

  return state.entries
    .filter((entry) => {
      const inScope = state.activeFeed
        ? entry.feedUrl === state.activeFeed
        : feedUrls.size === state.feeds.length || feedUrls.has(entry.feedUrl);
      const saved = state.activeFolder !== "saved" || entry.isSaved;
      const allowedBackfill =
        !entry.isBackfill ||
        state.activeFeed ||
        (state.activeFolder !== "today" && state.activeFolder !== "all");
      const matches =
        !query ||
        `${entry.title} ${entry.feedTitle} ${entry.folders.join(" ")} ${entry.summary}`
          .toLowerCase()
          .includes(query);

      return inScope && saved && allowedBackfill && matches;
    })
    .sort((a, b) => b.timestamp - a.timestamp);
}

function viewCopy(): { title: string; label: string; stream: string } {
  if (state.activeFeed) {
    const feed = state.feeds.find((item) => item.xmlUrl === state.activeFeed);
    return { title: feed?.title || "Feed", label: feed?.folder || "Feed", stream: feed?.title || "Feed" };
  }

  if (state.activeFolder === "today") {
    return { title: "Latest from your feeds", label: "Today", stream: "Today" };
  }

  if (state.activeFolder === "all") {
    return { title: "All subscriptions", label: "All feeds", stream: "All feeds" };
  }

  if (state.activeFolder === "saved") {
    return { title: "Saved articles", label: "Saved", stream: "Saved" };
  }

  return { title: state.activeFolder, label: "Folder", stream: state.activeFolder };
}

function renderFolders(): void {
  elements.folderList.innerHTML = state.folders
    .map(
      (folder) => `
        <button class="folder-button ${state.activeFolder === folder.title && !state.activeFeed ? "active" : ""}"
          type="button" data-folder="${escapeAttr(folder.title)}">
          <span>${escapeHtml(folder.title)}</span>
          <strong>${folder.feeds.length}</strong>
        </button>
      `
    )
    .join("");
}

function renderFeeds(): void {
  const feeds = visibleFeeds().filter((feed) =>
    `${feed.title} ${feed.folders?.join(" ") ?? feed.folder}`.toLowerCase().includes(state.query.toLowerCase())
  );

  elements.sourceCount.textContent = feeds.length.toString();
  elements.feedList.innerHTML = feeds
    .map(
      (feed) => `
        <button class="feed-button ${state.activeFeed === feed.xmlUrl ? "active" : ""}"
          type="button" data-feed="${escapeAttr(feed.xmlUrl)}">
          <span class="feed-avatar">${escapeHtml(initials(feed.title))}</span>
            <span class="feed-meta">
              <span>${escapeHtml(feed.title)}</span>
            <small>${escapeHtml(URLSafe(feed.htmlUrl || feed.xmlUrl))}</small>
          </span>
        </button>
      `
    )
    .join("");
}

function renderArticles(): void {
  const articles = visibleArticles();
  elements.todayCount.textContent = state.entries
    .filter((entry) => !entry.isBackfill && !entry.isRead)
    .length.toString();
  elements.allCount.textContent = state.feeds.length.toString();
  elements.savedCount.textContent = state.entries.filter((entry) => entry.isSaved).length.toString();

  if (!articles.length) {
    elements.articleList.innerHTML = `
      <div class="empty-state">
        <span class="empty-icon">RSS</span>
        <h2>No articles found</h2>
        <p>Refresh this view or choose another folder.</p>
      </div>
    `;
    return;
  }

  elements.articleList.innerHTML = articles
    .map((article) => {
      const image = safeWebUrl(article.image);
      return `
        <button class="article-card ${state.activeArticle === article.id ? "active" : ""} ${article.isRead ? "read" : ""} ${article.isBackfill ? "backfill" : ""}"
          type="button" data-article="${escapeAttr(article.id)}">
          <span class="thumb">
            ${
              image
                ? `<img src="${escapeAttr(image)}" alt="" loading="lazy" />`
                : escapeHtml(initials(article.feedTitle))
            }
          </span>
          <span class="article-copy">
            <span class="article-source">
              <span>${escapeHtml(article.feedTitle)}</span>
              <span>${escapeHtml(timeAgo(article.date))}</span>
            </span>
            <h2>${escapeHtml(article.title)}</h2>
            <p>${escapeHtml(article.summary)}</p>
          </span>
        </button>
      `;
    })
    .join("");
}

/** The article's full text without its markup, which is parsed but never added to the page. */
function paragraphs(article: Article): string[] {
  const { body } = new DOMParser().parseFromString(article.contentHtml.replace(/\s+/g, " "), "text/html");
  body
    .querySelectorAll("p, div, li, h1, h2, h3, h4, h5, h6, blockquote, pre, figure, figcaption, tr, br")
    .forEach((block) => {
      block.before("\n");
      block.after("\n");
    });
  const lines = (body.textContent || "").split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.length ? lines : [article.summary];
}

function renderDetail(): void {
  const article = state.entries.find((entry) => entry.id === state.activeArticle);

  if (!article) {
    elements.articlePanel.innerHTML = `
      <div class="empty-state">
        <span class="empty-icon">RSS</span>
        <h2>Select an article</h2>
        <p>${state.feeds.length ? "Browse your folders, feeds and saved items." : "Import an OPML file to add your feeds."}</p>
      </div>
    `;
    return;
  }

  const saved = article.isSaved;
  const image = safeWebUrl(article.image);
  const link = safeWebUrl(article.link);
  const inlineLinks = article.link ? [] : Array.from(new DOMParser().parseFromString(article.contentHtml,"text/html").querySelectorAll("a[href]"))
    .filter(a => /^https?:\/\//i.test(a.getAttribute("href")!))
    .map(a => '<p><a target="_blank" rel="noreferrer noopener" href="' + escapeAttr(a.getAttribute("href")!) + '">' + escapeHtml(a.textContent || "") + '</a></p>');
  elements.articlePanel.innerHTML = `
    ${image ? `<img class="hero-image" src="${escapeAttr(image)}" alt="" />` : ""}
    <div class="article-detail">
      <div class="detail-meta">
        <span>${escapeHtml(article.feedTitle)}</span>
        <span>${escapeHtml(article.folder)}</span>
        <span>${escapeHtml(timeAgo(article.date))}</span>
      </div>
      <h2>${escapeHtml(article.title)}</h2>
      ${paragraphs(article).map((text) => `<p>${escapeHtml(text)}</p>`).join("")}
      ${inlineLinks.join("")}
      <div class="detail-actions">
        ${link ? `<a class="primary-link" href="${escapeAttr(link)}" target="_blank" rel="noreferrer">Open original</a>` : escapeHtml(article.author) + " · " + escapeHtml(article.date)}
        <button class="secondary-button" type="button" data-save="${escapeAttr(article.id)}">
          ${saved ? "Unsave" : "Save"}
        </button>
        <button class="secondary-button" type="button" data-read="${escapeAttr(article.id)}">
          ${article.isRead ? "Mark unread" : "Mark read"}
        </button>
      </div>
    </div>
  `;
}

function renderStatus(): void {
  const copy = viewCopy();
  elements.viewTitle.textContent = copy.title;
  elements.contextLabel.textContent = copy.label;
  elements.streamTitle.textContent = copy.stream;
  const feedTotal = visibleFeeds().length;
  const loadedTotal = Math.min(sourceLimit(), feedTotal);

  elements.loadMoreButton.hidden = Boolean(state.activeFeed) || loadedTotal >= feedTotal;

  if (state.loading) {
    elements.loadStatus.textContent = "Loading live stories";
    return;
  }

  const visible = visibleArticles();
  const articles = visible.length;
  const suffix = state.errors.length ? `, ${state.errors.length} feed errors` : "";
  const articleSources = new Set(visible.map((article) => article.feedUrl)).size;
  const sourceCopy = state.activeFeed ? "" : ` from ${articleSources} of ${feedTotal} sources`;

  elements.loadStatus.textContent = `${articles} articles${sourceCopy}${suffix}`;
}

function render(): void {
  renderFolders();
  renderFeeds();
  renderArticles();
  renderDetail();
  renderStatus();
  document.querySelectorAll<HTMLButtonElement>(".nav-item").forEach((button) => {
    const active = state.activeFolder === button.dataset.view && !state.activeFeed;
    button.classList.toggle("active", active);
  });
}

async function refreshCurrent({ clearCache = false }: { clearCache?: boolean } = {}): Promise<void> {
  void clearCache;

  state.loading = true;
  state.errors = [];
  render();

  const feeds = feedsToLoad();
  try {
    const result = await fetchArticles(feeds);
    void refreshAlerts();
    const loaded = result.articles;
    state.errors = result.errors.map((error) => `${error.title}: ${error.error}`);

    const scopedUrls = new Set(feeds.map((feed) => feed.xmlUrl));
    state.entries = state.entries.filter((entry) => {
      return !scopedUrls.has(entry.feedUrl);
    });
    state.entries.push(...loaded);
  } catch (error) {
    state.errors.push(error instanceof Error ? error.message : "Could not load articles.");
  } finally {
    state.loading = false;
  }

  if (!state.activeArticle && state.entries.length) {
    state.activeArticle = visibleArticles()[0]?.id || null;
  }

  render();
}

async function init(): Promise<void> {
  const response = await fetch("/api/subscriptions");
  if (!response.ok) throw new Error(response.status === 401 ? "Sign in with your server token." : "Could not load subscriptions.");
  const body = (await response.json()) as { subscriptions: Subscription[] };
  state.feeds = body.subscriptions;
  const folderMap = new Map<string, Folder>();
  state.feeds.forEach((feed) => {
    for (const title of feed.folders ?? [feed.folder]) {
      const folder = folderMap.get(title) || { title, feeds: [] };
      folder.feeds.push(feed);
      folderMap.set(title, folder);
    }
  });
  state.folders = [...folderMap.values()];
  render();
  await refreshCurrent();
}

function setFolder(folder: string): void {
  state.activeFolder = folder;
  state.activeFeed = null;
  state.activeArticle = null;
  render();
  void refreshCurrent();
}

function setFeed(xmlUrl: string): void {
  state.activeFeed = xmlUrl;
  state.activeArticle = null;
  render();
  void refreshCurrent();
}

// Keep the same reader and actions when there is no room for the third column.
const narrow = window.matchMedia("(max-width: 1100px)");
const reader = document.createElement("dialog");
reader.className = "mobile-reader";
reader.setAttribute("aria-label", "Article");
const back = document.createElement("button");
back.className = "secondary-button";
back.textContent = "Back to list";
back.onclick = () => reader.close();
reader.append(back);
const grid = elements.articlePanel.parentElement!;
grid.after(reader);
reader.onclose = () => {
  grid.append(elements.articlePanel);
  elements.articleList.querySelector<HTMLButtonElement>(".article-card.active")?.focus({ preventScroll: true });
};
narrow.addEventListener("change", () => {
  if (!narrow.matches && reader.open) reader.close();
});

function selectArticle(id?: string): void {
  if (!id) return;
  state.activeArticle = id;
  renderDetail();
  elements.articlePanel.scrollTop = 0;
  if (narrow.matches && !reader.open) {
    reader.append(elements.articlePanel);
    reader.showModal();
  }
  const article = state.entries.find((entry) => entry.id === id);
  if (article && !article.isRead) {
    void updateArticleState(id, { isRead: true, action: "opened" });
    return;
  }
  render();
}

async function updateArticleState(id: string, changes: ReadingStateChange): Promise<void> {
  const article = await patchReadingState(id, changes);
  if (!article) return;

  state.entries = state.entries.map((entry) => (entry.id === id ? article : entry));
  render();
}

function escapeHtml(value: string): string {
  return `${value}`
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function escapeAttr(value: string): string {
  return escapeHtml(value);
}

export function safeWebUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (!["http:", "https:"].includes(parsed.protocol)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function URLSafe(value: string): string {
  try {
    return new URL(value).hostname.replace(/^www\./, "");
  } catch {
    return value || "feed";
  }
}

document.addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) return;
  const nav = event.target.closest<HTMLElement>("[data-view]");
  const folder = event.target.closest<HTMLElement>("[data-folder]");
  const feed = event.target.closest<HTMLElement>("[data-feed]");
  const article = event.target.closest<HTMLElement>("[data-article]");
  const save = event.target.closest<HTMLElement>("[data-save]");
  const read = event.target.closest<HTMLElement>("[data-read]");

  if (nav?.dataset.view) setFolder(nav.dataset.view);
  if (folder?.dataset.folder) setFolder(folder.dataset.folder);
  if (feed?.dataset.feed) setFeed(feed.dataset.feed);
  if (article?.dataset.article) selectArticle(article.dataset.article);
  if (save) {
    const id = save.dataset.save;
    if (!id) return;
    const articleToSave = state.entries.find((entry) => entry.id === id);
    if (articleToSave) {
      void updateArticleState(id, { isSaved: !articleToSave.isSaved, action: "saved_toggled" });
    }
  }
  if (read) {
    const id = read.dataset.read;
    if (!id) return;
    const articleToRead = state.entries.find((entry) => entry.id === id);
    if (articleToRead) {
      void updateArticleState(id, { isRead: !articleToRead.isRead, action: "read_toggled" });
    }
  }
});

elements.searchInput.addEventListener("input", () => {
  state.query = elements.searchInput.value;
  render();
});

elements.refreshButton.addEventListener("click", () => { void refreshCurrent({ clearCache: true }); });

elements.loadMoreButton.addEventListener("click", () => {
  state.scopeLimits.set(scopeKey(), sourceLimit() + 18);
  void refreshCurrent();
});

elements.markReadButton.addEventListener("click", () => {
  visibleArticles().forEach((article) => {
    if (!article.isRead) void updateArticleState(article.id, { isRead: true, action: "marked_visible_read" });
  });
});

document.addEventListener("keydown", (event) => {
  if (document.querySelector("dialog[open]:not(.mobile-reader)")) return;
  if (event.target instanceof Element && event.target.matches("input, textarea")) return;

  const articles = visibleArticles();
  const currentIndex = Math.max(
    0,
    articles.findIndex((article) => article.id === state.activeArticle)
  );
  const activeArticle = articles[currentIndex];
  const key = event.key.toLowerCase();

  if (key === "j") {
    selectArticle(articles[Math.min(articles.length - 1, currentIndex + 1)]?.id);
  }
  if (key === "k") {
    selectArticle(articles[Math.max(0, currentIndex - 1)]?.id);
  }
  if ((key === "m" || key === "r" || key === "u") && activeArticle) {
    const isRead = key === "m" ? !activeArticle.isRead : key === "r";
    void updateArticleState(activeArticle.id, { isRead, action: "shortcut" });
  }
});

init().catch((error) => {
  elements.loadStatus.textContent = error instanceof Error ? error.message : "Could not start.";
});

const importFile = getElement<HTMLInputElement>("#importFile");
const importButton = getElement<HTMLButtonElement>("#importButton");
importButton.addEventListener("click", () => importFile.click());
importFile.addEventListener("change", () => { void importLibrary(); });

async function importLibrary() {
  const file = importFile.files?.[0];
  if (!file) return;
  importButton.disabled = true;
  try {
    const response = await fetch("/api/opml", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ opml: await file.text() })
    });
    if (!response.ok) throw new Error((await response.json()).error || "Import failed.");
    location.reload();
  } catch (error) {
    window.alert(error instanceof Error ? error.message : "Import failed.");
  } finally {
    importFile.value = "";
    importButton.disabled = false;
  }
}
