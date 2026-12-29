import type { ArticleWithState, Subscription } from "./types.js";

export interface ArticleResponse {
  articles: ArticleWithState[];
  errors: Array<{ title: string; error: string }>;
}

export interface ReadingStateChange {
  isRead?: boolean;
  isSaved?: boolean;
  action: string;
}

export async function fetchArticles(feeds: Subscription[]): Promise<ArticleResponse> {
  const params = new URLSearchParams();
  feeds.forEach((feed) => params.append("subscriptionId", feed.id));

  const response = await fetch(`/api/articles?${params.toString()}`);
  if (!response.ok) {
    const body = (await response.json().catch(() => ({
      error: "Could not load articles."
    }))) as { error: string };
    throw new Error(body.error);
  }

  return response.json() as Promise<ArticleResponse>;
}

export async function patchReadingState(
  id: string,
  changes: ReadingStateChange
): Promise<ArticleWithState | null> {
  const response = await fetch("/api/reading-state", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ articleId: id, ...changes })
  });
  if (!response.ok) return null;

  const body = (await response.json()) as { article: ArticleWithState };
  return body.article;
}
