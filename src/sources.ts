import { createDialogController } from "./dialog-state.js";

export async function post(path: string, body: object, signal?: AbortSignal) {
  const response = await fetch("/api/" + path, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

const panel = document.createElement("dialog");
panel.style.cssText = "max-width:min(92vw,40rem);max-height:85vh;overflow:auto;overflow-wrap:anywhere";
panel.innerHTML =
  '<button type="button">Close</button><h2>Follow a website</h2><label>Website, JSON Feed or sitemap <input type="url" required></label> <label>Folder <input></label><p><select aria-label="Page area"><option value="">Automatic article list</option></select> <label><input type="checkbox"> Monitor selected text</label></p><button>Preview</button><section aria-live="polite"></section>';
document.body.append(panel);
const [close, preview] = panel.querySelectorAll("button");
const [address, folder, monitor] = panel.querySelectorAll("input");
const areas = panel.querySelector("select")!;
areas.style.maxWidth = "100%";
const output = panel.querySelector("section")!;

function show(dialog: HTMLDialogElement) {
  if (typeof dialog.showModal === "function" && typeof dialog.close === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
}

const panelState = createDialogController((busy) => {
  close.disabled = preview.disabled = areas.disabled = busy;
  address.disabled = folder.disabled = monitor.disabled = busy || Boolean(repair);
  for (const button of output.querySelectorAll("button")) button.disabled = busy;
});

close.onclick = () => {
  panelState.invalidate();
  if (typeof panel.close === "function") panel.close();
  else panel.removeAttribute("open");
};

export function action(parent: Element, title: string, run: () => void | Promise<void>) {
  const button = document.createElement("button");
  button.textContent = title;
  button.onclick = () => {
    void run();
  };
  parent.append(button);
  return button;
}

const nav = document.querySelector(".nav-section")!;
let repair = "";
let reloading = false;
panel.oncancel = (event) => {
  if (panelState.saving || reloading) event.preventDefault();
  else panelState.invalidate();
};

function openPanel(id = "", url = "", watch = false) {
  if (reloading) return;
  panelState.invalidate();
  preview.disabled = areas.disabled = false;
  repair = id;
  output.replaceChildren();
  areas.length = 1;
  address.value = url;
  monitor.checked = watch;
  address.disabled = monitor.disabled = folder.disabled = Boolean(id);
  panel.querySelector("h2")!.textContent = id ? "Repair website selection" : "Follow a website";
  show(panel);
  if (id) preview.click();
}

action(nav, "Follow website", () => openPanel());
const repairs = document.createElement("div");
nav.append(repairs);
const alertsState = createDialogController();

export async function refreshAlerts() {
  const token = alertsState.begin();
  try {
    const response = await fetch("/api/website/alerts");
    if (!response.ok) return;
    const items = await response.json();
    if (!alertsState.isCurrent(token)) return;
    repairs.replaceChildren();
    for (const item of items) {
      action(repairs, "Repair " + item.title, () => openPanel(item.id, item.url, item.monitor));
    }
  } catch {
    /* Keep the previous repair actions while offline. */
  }
}
void refreshAlerts();

address.oninput = () => {
  areas.length = 1;
  output.replaceChildren();
};
areas.onchange = monitor.onchange = () => output.replaceChildren();

preview.onclick = () => { void previewPage(); };

async function previewPage(skipDiscovery = false) {
  const rule = { url: address.value.trim(), selector: areas.value, monitor: monitor.checked };
  output.textContent = "Looking for feeds…";
  const token = panelState.begin();
  const target = repair;
  preview.disabled = true;
  address.disabled = monitor.disabled = areas.disabled = true;
  try {
    if (!rule.url) throw new Error("Enter a website address.");
    if (!rule.url.includes("://")) rule.url = "https://" + rule.url;
    if (!skipDiscovery && !target && !rule.selector && !rule.monitor) {
      const response = await fetch("/api/discover?url=" + encodeURIComponent(rule.url));
      const data = await response.json();
      if (!panelState.isCurrent(token)) return;
      if (!response.ok) throw new Error(data.error);
      if (data.feeds.length) {
        output.replaceChildren();
        for (const feed of data.feeds) {
          action(output, "Follow " + feed.title + " · " + feed.xmlUrl, () => follow("subscriptions", feed));
        }
        action(output, "Choose a page area", () => previewPage(true));
        return;
      }
    }
    const page = await post("website", rule);
    if (!panelState.isCurrent(token)) return;
    areas.length = 1;
    for (const area of page.areas) areas.add(new Option(area.sample, area.selector));
    areas.value = rule.selector;
    output.textContent = page.entries.length ? page.title : "Select a page area above and preview again.";
    if (!target && !page.entries.length && page.sitemaps?.length) {
      output.textContent = "Choose a sitemap to preview.";
      for (const url of page.sitemaps) {
        action(output, url, () => {
          address.value = url;
          areas.length = 1;
          return previewPage(true);
        });
      }
      return;
    }
    for (const item of page.entries) {
      const row = document.createElement("p");
      row.textContent = item.title + " · " + item.link;
      output.append(row);
    }
    if (page.entries.length) {
      action(output, target ? "Save repair" : "Follow", () => follow("website", { ...rule, repair: target }));
    }
  } catch (e) {
    if (panelState.isCurrent(token)) output.textContent = String(e);
  } finally {
    if (panelState.isCurrent(token)) {
      preview.disabled = areas.disabled = false;
      address.disabled = monitor.disabled = Boolean(repair);
    }
  }
}

async function follow(path: string, body: object) {
  if (reloading) return;
  await panelState.runSave(async () => {
    try {
      await post(path, { ...body, folder: folder.value, follow: true });
      reloading = true;
      if (typeof panel.close === "function") panel.close();
      else panel.removeAttribute("open");
      location.reload();
    } catch (e) {
      output.textContent = String(e);
    }
  });
  if (reloading) {
    close.disabled = preview.disabled = true;
  }
}

action(nav, "Newsletter inbox", async () => {
  const dialog = document.createElement("dialog");
  dialog.className = "newsletter-inbox";
  document.body.append(dialog);
  let created = false;
  const closeInbox = action(dialog, "Close", () => {
    inboxState.invalidate();
    dialog.remove();
    if (created) location.reload();
  });
  const inboxState = createDialogController((busy) => {
    for (const button of dialog.querySelectorAll("button")) button.disabled = busy;
    createBtn.disabled = busy || created;
  });
  dialog.oncancel = (event) => {
    event.preventDefault();
    if (!inboxState.saving && !closeInbox.disabled) closeInbox.click();
  };
  const result = document.createElement("p");
  dialog.append(result);
  show(dialog);

  function display(id: string, title: string, revoked: boolean) {
    const row = document.createElement("p");
    dialog.append(row);
    const revokedText = title + " · Revoked";
    if (revoked) {
      row.textContent = revokedText;
      return;
    }
    action(row, "Revoke " + title, () => inboxState.runSave(async () => {
      try {
        await post("newsletters", { revoke: id }, AbortSignal.timeout(15000));
        row.textContent = revokedText;
        if (result.dataset.id === id) result.textContent = "";
      } catch {
        row.append(" Could not confirm revocation. Retry or reopen the inbox.");
      }
    }));
  }

  const createBtn = action(dialog, "Create local test address", async () => {
    const title = prompt("Newsletter title")?.trim();
    if (!title) return;
    const folderName = prompt("Folder", "Newsletters");
    if (folderName === null) return;
    await inboxState.runSave(async () => {
      try {
        const data = await post("newsletters", { title, folder: folderName });
        created = true;
        result.dataset.id = data.id;
        result.textContent = "Copy now (synthetic delivery only) · " + data.address;
        display(data.id, title, false);
      } catch (e) {
        result.textContent = String(e);
      }
    });
  });

  createBtn.disabled = true;
  try {
    const response = await fetch("/api/newsletters");
    if (!response.ok) throw new Error("Could not load inboxes.");
    for (const item of await response.json()) display(item.id, item.title, item.revoked);
  } catch (e) {
    result.textContent = String(e);
  } finally {
    if (!created) createBtn.disabled = false;
  }
});
