import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createAppServer } from "./app-server.js";
import { Refresher } from "./feed-fetcher.js";
import { parseSubscriptions } from "./feed-model.js";
import { Store } from "./store.js";

const root = process.cwd();
const port = Number.parseInt(process.env.PORT || "4173", 10);
const host = process.env.HOST || "127.0.0.1";
const token = process.env.PRUZE_TOKEN || undefined;
const databasePath = process.env.PRUZE_DB || join(root, "data", "pruze.db");
const refreshMinutes = Number(process.env.REFRESH_MINUTES || 30);
const allowPrivateNetworks = process.env.PRUZE_ALLOW_PRIVATE_FEEDS === "1";

if (!["127.0.0.1", "::1", "localhost"].includes(host) && !token) {
  console.error(
    "Set PRUZE_TOKEN before listening beyond this computer, so other people on the network cannot read or change your feeds."
  );
  process.exit(1);
}

mkdirSync(dirname(databasePath), { recursive: true });
const store = new Store(databasePath);

const importPath = process.env.PRUZE_IMPORT;
if (importPath && !store.subscriptions().length) {
  const added = store.subscribe(parseSubscriptions(readFileSync(importPath, "utf8")), Date.now());
  console.log(`Imported ${added} subscriptions`);
}

const refresher = new Refresher(store, { allowPrivateNetworks });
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

createAppServer({ store, refresher, root, token, allowPrivateNetworks }).listen(port, host, () => {
  console.log(`Pruze running at http://${host}:${port}`);
});
