import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "./store.js";
import { inbox, deliver } from "./newsletter.js";

test("scoped, revocable inbox renders inert text and explicit links once", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const a = inbox(store,"Digest","Reading");
  const b = inbox(store,"Digest","Other");
  assert.notEqual(a.address,b.address);
  assert.ok(!JSON.stringify(store.subscriptions()).includes(a.address));
  const msg = { address:a.address, messageId:"123", from:"Editor", date:new Date().toISOString(),
    subject:"Issue", html:'<p>Hello</p><img src="https://pixel.test/"><script>bad()</script><style>bad</style><a href="javascript:bad()">Unsafe</a><a onclick="bad()" href="https://example.test/story">Story</a>' };
  assert.ok(deliver(store,msg));
  assert.ok(deliver(store,msg));
  assert.equal(store.articles(a.id).length,1);
  const article = store.articles(a.id)[0];
  assert.equal(article.author,msg.from);
  assert.equal(article.date,msg.date);
  assert.equal(article.folder,"Reading");
  assert.match(article.contentHtml,/Hello.*https:\/\/example.test\/story/);
  assert.doesNotMatch(article.contentHtml,/bad|pixel|javascript|onclick|<img/);
  assert.equal(article.image,"");
  store.mailbox(a.id,"revoked");
  assert.equal(deliver(store,{...msg,messageId:"456"}),false);
  assert.ok(deliver(store,{...msg,address:b.address}));
  store.unsubscribe(b.id);
  assert.equal(deliver(store,{...msg,address:b.address}),false);
});
