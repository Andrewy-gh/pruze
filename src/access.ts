function accessPrompt(value: string): boolean {
  const text = value.replace(/\s+/g, " ").trim();
  return /(?:^|[.!?]\s*)(subscribe|sign in|log in|register) (now )?to (continue reading|read (the )?(full article|rest( of (this|the) article)?))[.!]?$/i.test(text)
    || /^subscribers only[.!]?$/i.test(text);
}

// Check the original page while forms and asides are still present. Use block
// boundaries so that controls cannot obscure a heading, even without whitespace.
const boundaries = new Set("article main section div aside form p h1 h2 h3 h4 h5 h6 button br li label".split(" "));
function hasAccessNotice(root: Element): boolean {
  let line = "";
  function flush() {
    const found = accessPrompt(line);
    line = "";
    return found;
  }
  function visit(node: Node): boolean {
    if (node.nodeType === 3) line += node.textContent;
    if (node.nodeType !== 1) return false;
    const el = node as Element;
    if (el.matches("script,style,template,noscript,blockquote,q,code,pre,nav,footer")) return false;
    const block = boundaries.has(el.localName);
    if (block && flush()) return true;
    for (const child of el.childNodes) {
      if (visit(child)) return true;
    }
    return block && flush();
  }
  return visit(root) || flush();
}

export function accessIssue(document: Document) {
  // Exclude dormant prompts and their descendants from both detection and output.
  for (const el of document.querySelectorAll<HTMLElement>('[hidden], [aria-hidden="true" i], [style]')) {
    if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden")?.toLowerCase() === "true" ||
        el.style?.display === "none" || el.style?.visibility === "hidden") el.remove();
  }
  if (!document.body) return { code: "empty" };
  const regions = document.querySelectorAll("main, article, article + aside, article + form, main + aside, main + form");
  if (Array.from(regions.length ? regions : [document.body]).some(hasAccessNotice)) {
    return { code: "restricted" };
  }
}
