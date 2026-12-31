import { mock } from "node:test";
import { existsSync, writeFileSync } from "node:fs";
import * as full from "../../dist/full-text.js";

mock.module("../../dist/full-text.js", {
  namedExports: {
    ...full,
    download: async (url) => {
      const id = existsSync(process.env.FIXTURE_CHANGED_FILE || "changed") ? "new" : "old";
      return {
        url,
        bytes: Buffer.from(`<title>Fixture</title><main id="${id}"><a href="/story">Story</a></main>`),
        type: "text/html"
      };
    }
  }
});

const { Store } = await import("../../dist/store.js");
const { Refresher } = await import("../../dist/feed-fetcher.js");
const { createAppServer } = await import("../../dist/app-server.js");

const store = new Store(":memory:");
const server = createAppServer({
  store,
  refresher: new Refresher(store),
  discover: async () => [],
  root: process.cwd()
});
const portFile = process.env.FIXTURE_PORT_FILE || "port";
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  writeFileSync(portFile, String(typeof addr === "object" && addr ? addr.port : ""));
});
