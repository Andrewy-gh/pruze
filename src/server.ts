import { mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createAppServer } from "./app-server.js";
import { Refresher } from "./feed-fetcher.js";
import { parseSubscriptionsWithStats } from "./feed-model.js";
import { Store } from "./store.js";

const root = process.cwd();
const port = Number.parseInt(process.env.PORT || "4173", 10);
const host = process.env.HOST || "127.0.0.1";
const token = process.env.PRUZE_TOKEN || undefined;
const databasePath = process.env.PRUZE_DB || join(root, "data", "pruze.db");
const importOpmlPath = process.env.FEEDLY_IMPORT_OPML || process.env.PRUZE_IMPORT || "";
const refreshMinutes = Number.parseInt(process.env.REFRESH_MINUTES || "30", 10);

if (!["127.0.0.1", "::1", "localhost"].includes(host) && !token) {
  console.error(
    "Set PRUZE_TOKEN before listening beyond this computer, so other people on the network cannot read or change your feeds."
  );
  process.exit(1);
}

mkdirSync(dirname(databasePath), { recursive: true });
const store = new Store(databasePath);

if (store.isEmpty && importOpmlPath) {
  // Everything in the export was already followed on the export date in its name, so
  // articles published since then are new rather than Backfill.
  const exportedOn = Date.parse(basename(importOpmlPath).match(/\d{4}-\d{2}-\d{2}(?=\.opml$)/)?.[0] || "");
  const { subscriptions, skippedSynthetic } = parseSubscriptionsWithStats(readFileSync(importOpmlPath, "utf8"));
  const added = store.subscribe(subscriptions, exportedOn || Date.now());
  const skippedNote = skippedSynthetic ? ` (skipped ${skippedSynthetic} non-RSS entries)` : "";
  console.log(`Imported ${added} subscriptions from ${basename(importOpmlPath)}${skippedNote}`);
} else if (store.isEmpty) {
  console.log("Empty database. Set FEEDLY_IMPORT_OPML=/path/to/subscriptions.opml to import feeds on startup.");
}

const refresher = new Refresher(store);
if (refreshMinutes > 0) {
  refresher.refreshInBackground();
  setInterval(() => refresher.refreshInBackground(), refreshMinutes * 60_000);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    // Closing folds the write-ahead log into the database file, so that file is complete.
    store.close();
    process.exit(0);
  });
}

createAppServer({ store, refresher, root, token }).listen(port, host, () => {
  console.log(`Pruze running at http://${host}:${port}`);
});
