import type { SyncAction } from "./types.js";

/** `id` is empty when the action had none. */
export interface Rejection {
  id: string;
  reason: string;
}

/**
 * Checks actions sent by a client and drops any field the server does not expect.
 * An invalid action is set aside instead of failing the request: a client resends its queue
 * until it is accepted, so one bad action would otherwise block every later one for good.
 */
export function parseActions(body: unknown): { actions: SyncAction[]; rejected: Rejection[] } {
  const list = (body as { actions?: unknown } | null)?.actions;
  if (!Array.isArray(list)) throw new Error("Expected a list of actions.");
  const actions: SyncAction[] = [];
  const rejected: Rejection[] = [];
  for (const item of list) {
    try {
      actions.push(parseAction(item));
    } catch (error) {
      const id = (item as { id?: unknown } | null)?.id;
      rejected.push({
        id: typeof id === "string" ? id : "",
        reason: error instanceof Error ? error.message : "Invalid action."
      });
    }
  }
  return { actions, rejected };
}

function parseAction(value: unknown): SyncAction {
  const raw = (value ?? {}) as Record<string, unknown>;
  const text = (key: string): string => {
    const field = raw[key];
    if (typeof field !== "string" || !field) throw new Error(`Action is missing ${key}.`);
    return field;
  };
  const flag = (): boolean => {
    if (typeof raw.value !== "boolean") throw new Error("Action is missing value.");
    return raw.value;
  };
  const phrases = (): string[] => {
    const list = raw.phrases;
    if (!Array.isArray(list) || list.some((item) => typeof item !== "string")) {
      throw new Error("Action is missing phrases.");
    }
    return list as string[];
  };
  if (typeof raw.at !== "number" || !Number.isFinite(raw.at)) throw new Error("Action is missing at.");
  const base = { id: text("id"), at: Math.floor(raw.at) };

  switch (raw.kind) {
    case "read":
    case "saved":
      return { ...base, kind: raw.kind, articleId: text("articleId"), value: flag() };
    case "readCleared":
      return { ...base, kind: "readCleared", articleId: text("articleId") };
    case "note":
      if (typeof raw.text !== "string") throw new Error("Action is missing text.");
      return { ...base, kind: "note", articleId: text("articleId"), text: raw.text };
    case "boardItem":
      return {
        ...base,
        kind: "boardItem",
        articleId: text("articleId"),
        boardId: text("boardId"),
        value: flag()
      };
    case "board":
      return { ...base, kind: "board", boardId: text("boardId"), title: text("title") };
    case "boardDeleted":
      return { ...base, kind: "boardDeleted", boardId: text("boardId") };
    case "highlights":
      return { ...base, kind: "highlights", articleId: text("articleId"), phrases: phrases() };
    case "favorites":
      return { ...base, kind: "favorites", phrases: phrases() };
    default:
      throw new Error("Unknown action.");
  }
}
