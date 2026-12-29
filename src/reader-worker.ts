import { parentPort, workerData } from "node:worker_threads";
import { Readability } from "@mozilla/readability";
import { JSDOM, VirtualConsole } from "jsdom";

// No script execution, subresource loading or forwarding of publisher console output.
const { bytes, url, type } = workerData;
const { document } = new JSDOM(Buffer.from(bytes), {
  url, contentType: type, virtualConsole: new VirtualConsole()
}).window;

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

function extract() {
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
  document.querySelectorAll("style,iframe,object,embed,svg,math,form,template,noscript,img,picture,video,audio").forEach(el => el.remove());

  const article = new Readability(document, { maxElemsToParse: 20000, serializer: el => el }).parse();
  const output = document.createElement("div");
  if (article?.content) copy(article.content, output);
  const text = output.textContent.replace(/\s+/g, " ").trim();
  if (text.length < 100) return { code: "empty" };
  const html = output.innerHTML;
  return Buffer.byteLength(html) > 512 * 1024 ? { code: "too_large" } : { html };
}

const allowed = new Set("p div section article h1 h2 h3 h4 h5 h6 blockquote pre code ul ol li br hr strong b em i s sub sup a figure figcaption table thead tbody tr th td".split(" "));

// Rebuild from text and a fixed vocabulary. Only resolved web links and normalized cell spans survive.
function copy(node: Node, parent: HTMLElement): void {
  if (node.nodeType === 3) parent.append(node.textContent || "");
  if (node.nodeType !== 1) return;
  const el = node as Element;
  if (["script", "style", "template", "svg", "math", "iframe"].includes(el.localName)) return;
  let target = parent;
  if (allowed.has(el.localName)) {
    target = document.createElement(el.localName);
    if (el.localName === "a" && el.hasAttribute("href")) {
      const href = URL.parse(el.getAttribute("href")!, url);
      if (href && ["http:", "https:"].includes(href.protocol) && !href.username && !href.password) {
        target.setAttribute("href", href.href);
      }
    }
    if (el.localName === "td" || el.localName === "th") {
      const cell = el as HTMLTableCellElement;
      if (cell.rowSpan !== 1) target.setAttribute("rowspan", String(cell.rowSpan));
      if (cell.colSpan !== 1) target.setAttribute("colspan", String(cell.colSpan));
    }
    parent.append(target);
  }
  for (const child of el.childNodes) copy(child, target);
}

parentPort!.postMessage(extract());
