import { createHash } from "node:crypto";
import { elementLabel } from "./website-parsers.js";

export const digest = (s: string) => createHash("sha256").update(s).digest("hex");

export interface PageArea {
  selector: string;
  sample: string;
}

/**
 * Discovers structurally unique candidate regions from the document and resolves an
 * optional saved selector without evaluating arbitrary publisher CSS.
 */
export function discoverAreas(doc: Document, savedSelector: string): { areas: PageArea[]; root: Element | null } {
  const areas: PageArea[] = [];
  let root: Element | null = savedSelector ? null : doc.body;
  const candidates = doc.querySelectorAll("main,section,article,ul,ol,div,table,aside");

  // Do not offer indistinguishable sibling regions: a positional selector can
  // silently switch to another topic when a publisher reorders the page.
  const idCounts = new Map<string, number>();
  for (const el of doc.querySelectorAll("[id]")) idCounts.set(el.id, (idCounts.get(el.id) || 0) + 1);
  const signatures = new WeakMap<Element, string>();
  const counts = new WeakMap<Element, Map<string, number>>();

  function segment(el: Element): string | null {
    const parent = el.parentElement!;
    let siblings = counts.get(parent);
    if (!siblings) {
      siblings = new Map();
      counts.set(parent, siblings);
      for (const child of parent.children) {
        const key = JSON.stringify([child.localName, child.id, child.className, child.getAttribute("aria-label")]);
        signatures.set(child, key);
        siblings.set(key, (siblings.get(key) || 0) + 1);
      }
    }
    const key = signatures.get(el)!;
    return siblings.get(key) === 1 ? digest(key).slice(0, 16) : null;
  }

  region: for (const node of candidates) {
    if (areas.length >= 80 && (!savedSelector || root)) break;
    const parts: string[] = [];
    for (let el: Element | null = node; el && el !== doc.body; el = el.parentElement) {
      if (idCounts.get(el.id) === 1 && /^[a-zA-Z][\w-]*$/.test(el.id)) {
        parts.unshift("#" + el.id);
        break;
      }
      const key = segment(el);
      if (!key) continue region;
      parts.unshift(key);
    }
    const selector = parts.join(" > ");
    if (areas.length >= 80 && selector !== savedSelector) continue;
    const sample = elementLabel(node).slice(0, 90);
    if (!sample) continue;
    areas.push({ selector, sample });
    if (selector === savedSelector) root = node;
  }

  return { areas, root };
}

/** Extracts text and change-detection fingerprint for a monitored region. */
export function extractMonitorSnapshot(root: Element | null, hasSelector: boolean): { body: string; fingerprint: string } {
  if (!hasSelector || !root) return { body: "", fingerprint: "" };
  const body = elementLabel(root);
  if (!body) return { body: "", fingerprint: "" };
  return { body, fingerprint: digest(body) };
}
