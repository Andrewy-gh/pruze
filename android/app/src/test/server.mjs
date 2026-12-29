// One private in-memory server per test. Never read the user's OPML or database.
import { Store } from "../../../../dist/store.js";
import { createAppServer } from "../../../../dist/app-server.js";
import { normalizeArticles } from "../../../../dist/feed-model.js";

const store = new Store(":memory:");
store.subscribe([{
  id: "sub_1", title: "Example", folder: "Tech", folders: ["Tech", "Projects"],
  xmlUrl: "https://example.org/rss", htmlUrl: ""
}], Date.now() - 86400000);
const sub = store.subscription("sub_1");
store.saveArticles(sub, normalizeArticles(`<rss><channel><item><guid>a</guid>
  <title>First article</title><link>https://example.org/a</link>
  <description>Body text</description><pubDate>${new Date().toUTCString()}</pubDate>
</item></channel></rss>`, sub));

const server = createAppServer({
  store, refresher: { isRefreshing: false }, root: ".", token: "test-only"
});
server.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + server.address().port));
process.stdin.resume().on("end", () => process.exit(0));
