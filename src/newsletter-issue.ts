export interface IssueStory {
  title: string;
  link: string;
  summary: string;
  readingTime: string;
  sponsored: boolean;
  references: { label: string; link: string }[];
}

export interface NewsletterIssue {
  sections: { title: string; stories: IssueStory[] }[];
  partial: boolean;
}

function text(element: Element | null): string {
  return element?.textContent.replace(/\s+/g, " ").trim() ?? "";
}

// Read only the publisher's structured issue blocks. Never load a story,
// tracking pixel or sponsor destination to fill in a missing summary.
export function parseIssue(document: Document, base: string): NewsletterIssue | null {
  const sections: NewsletterIssue["sections"] = [];
  let partial = false;
  document.querySelectorAll("script,nav,footer,aside").forEach(node => node.remove());
  for (const section of document.querySelectorAll("section")) {
    const cards = section.querySelectorAll(":scope > article");
    if (!cards.length) continue;
    const title = text(section.querySelector(":scope > header h3, :scope > h2"));
    const stories: IssueStory[] = [];
    for (const card of cards) {
      const anchor = card.querySelector(":scope > a[href], :scope > h3 a[href]");
      const heading = text(anchor);
      const href = anchor?.getAttribute("href")?.trim().replaceAll("&amp;", "&");
      const destination = href && URL.parse(href, base);
      const body = card.querySelector(":scope > .newsletter-html, :scope > [data-summary]");
      if (!heading || !destination || !["http:", "https:"].includes(destination.protocol) ||
          destination.username || destination.password || !body) {
        partial = true;
        continue;
      }
      for (const block of body.querySelectorAll("p,br,li,div")) block.after(" ");
      const summary = text(body);
      if (!summary) {
        partial = true;
        continue;
      }
      const readingTime = heading.match(/\((\d+ (?:min(?:ute)?s? read|minutes? watch))\)$/i);
      const sponsored = /\b(?:sponsor(?:ed)?|advertisement)\b/i.test(title) ||
        /\((?:sponsor(?:ed)?|advertisement)\)/i.test(heading);
      const references: IssueStory["references"] = [];
      for (const node of body.querySelectorAll("a[href]")) {
        const raw = node.getAttribute("href")?.trim().replaceAll("&amp;", "&");
        const url = raw && URL.parse(raw, base);
        if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) continue;
        if (url.href !== destination.href && !references.some(ref => ref.link === url.href)) {
          references.push({ label: text(node) || url.hostname, link: url.href });
        }
      }
      stories.push({
        references,
        title: readingTime ? heading.slice(0, readingTime.index).trim() : heading,
        link: destination.href, summary, readingTime: readingTime?.[1] ?? "", sponsored
      });
    }
    if (stories.length) sections.push({ title, stories });
  }
  if (!sections.length) return null;
  const count = sections.reduce((total, section) => total + section.stories.length, 0);
  return { sections, partial: partial || count !== document.querySelectorAll("article").length };
}
