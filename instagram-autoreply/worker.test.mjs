// Run: node --test instagram-autoreply/   (Node 22+, nothing to install)
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { makeEnv, fakeInstagram, ORIGIN } from "./test-helpers.mjs";
import worker, { hasKeyword, readRule } from "./worker.js";

async function call(env, path, { form, headers = {}, body, method } = {}) {
  const waits = [];
  const res = await worker.fetch(
    new Request(ORIGIN + path, {
      method: method || (form || body ? "POST" : "GET"),
      headers: { ...(form ? { origin: ORIGIN } : {}), ...(env.cookie ? { cookie: env.cookie } : {}), ...headers },
      body: form ? new URLSearchParams(form) : body,
    }),
    env,
    { waitUntil: (p) => waits.push(p) },
  );
  await Promise.all(waits);
  return res;
}
async function login(env) {
  const res = await call(env, "/login", { form: { password: env.ADMIN_PASSWORD } });
  env.cookie = res.headers.get("set-cookie").split(";")[0];
}
async function setup(rule) {
  const env = makeEnv();
  const ig = fakeInstagram();
  await login(env);
  const to = new URL((await call(env, "/connect")).headers.get("location"));
  assert.equal(to.searchParams.get("redirect_uri"), ORIGIN + "/callback");
  const res = await call(env, `/callback?code=abc&state=${to.searchParams.get("state")}`);
  assert.match(decodeURIComponent(res.headers.get("location")), /connected\. Instant notifications are on/);
  if (rule) assert.match((await call(env, "/rule", { form: rule })).headers.get("location"), /\?ok=/);
  return { env, ig };
}
const comment = (id, text, extra = {}) => ({ id, text, from: { id: "u-" + id, username: "user" + id }, media: { id: "111" }, ...extra });
async function push(env, ...values) {
  const body = JSON.stringify({ object: "instagram", entry: [{ id: "999", time: 1, changes: values.map((value) => ({ field: "comments", value })) }] });
  const sig = createHmac("sha256", env.IG_APP_SECRET).update(body).digest("hex");
  return call(env, "/webhook", { body, headers: { "x-hub-signature-256": "sha256=" + sig } });
}
const GUIDE = { name: "Guide", keywords: "guide", media_id: "", dm: "Hey {username} https://x.test/g", replies: "Sent!" };
const status = (env, id) => env.raw.prepare("SELECT * FROM comments WHERE id = ?").get(id);
const cron = (env) => worker.scheduled({}, env);

test("keywords match whole words in any case", () => {
  assert.ok(hasKeyword("GUIDE!! please", "guide"));
  assert.ok(!hasKeyword("guided", "guide"));
  assert.ok(hasKeyword("sì grazie", "sì"));
  assert.ok(hasKeyword("c++ (v2)", "c++"));
});

test("a matching comment gets the DM, then the public reply", async () => {
  const { env, ig } = await setup(GUIDE);
  await push(env, comment("1", "Guide please"));
  assert.deepEqual(ig.sent, [
    { path: "/me/messages", body: { recipient: { comment_id: "1" }, message: { text: "Hey user1 https://x.test/g" } } },
    { path: "/1/replies", body: { message: "Sent!" } },
  ]);
  assert.equal(status(env, "1").status, "done");
});

test("no double sends: webhook retry, poll, and a second comment by the same person", async () => {
  const { env, ig } = await setup(GUIDE);
  await push(env, comment("1", "guide"));
  await push(env, comment("1", "guide"));
  ig.comments["111"] = [{ id: "1", text: "guide", username: "user1", timestamp: new Date().toISOString() }];
  await cron(env);
  await push(env, comment("2", "guide", { from: { id: "u-1", username: "user1" } }));
  assert.equal(ig.sent.length, 2);
  assert.equal(status(env, "2").status, "skipped");
});

test("own comments and non-matching comments are ignored", async () => {
  const { env, ig } = await setup({ ...GUIDE, keywords: "" });
  await push(env, comment("1", "hi", { from: { id: "999", username: "me" } }));
  await push(env, comment("2", "hi", { from: { id: "other-id", username: "pgp" } }));
  await push(env, comment("3", "hi", { parent_id: "77" }));
  assert.equal(ig.sent.length, 0);
});

test("a failed DM never claims 'Sent!' publicly, and is retried", async () => {
  const { env, ig } = await setup(GUIDE);
  ig.fail = (path) => path === "/me/messages" && { status: 400, code: 100, message: "nope" };
  await push(env, comment("1", "guide"));
  assert.equal(ig.sent.length, 0);
  assert.equal(status(env, "1").status, "queued");
  ig.fail = null;
  await cron(env);
  assert.equal(ig.sent.length, 0, "waits before retrying");
  env.raw.exec("UPDATE comments SET next_try = 0");
  await cron(env);
  assert.deepEqual(ig.sent.map((s) => s.path), ["/me/messages", "/1/replies"]);
});

test("a rate limit pauses everything, and nobody is lost", async () => {
  const { env, ig } = await setup(GUIDE);
  let calls = 0;
  ig.fail = (path) => path === "/me/messages" && (calls++, { status: 400, code: 613, message: "slow down" });
  await push(env, comment("1", "guide"), comment("2", "guide"), comment("3", "guide"));
  await push(env, comment("4", "guide"));
  await cron(env);
  assert.equal(calls, 1);
  ig.fail = null;
  env.raw.exec("UPDATE comments SET next_try = 0; UPDATE kv SET v = '0' WHERE k = 'paused_until'");
  await cron(env);
  assert.equal(ig.sent.length, 8);
});

test("a failed public reply is not repeated", async () => {
  const { env, ig } = await setup({ ...GUIDE, dm: "" });
  ig.fail = (path) => path.endsWith("/replies") && { status: 500, message: "oops" };
  await push(env, comment("1", "guide"));
  ig.fail = null;
  env.raw.exec("UPDATE comments SET next_try = 0");
  await cron(env);
  assert.equal(ig.sent.length, 0);
  assert.equal(status(env, "1").status, "failed");
});

test("the every-minute check answers missed comments but not ones older than the rule", async () => {
  const { env, ig } = await setup(GUIDE);
  const at = (s) => new Date(Date.now() + s * 1000).toISOString().replace(/\.\d+Z$/, "+0000");
  ig.comments["111"] = [
    { id: "new", text: "guide", username: "ann", timestamp: at(5) },
    { id: "old", text: "guide", username: "bob", timestamp: at(-3600) },
  ];
  await cron(env);
  assert.deepEqual(ig.sent.map((s) => s.path), ["/me/messages", "/new/replies"]);
});

test("a busy minute stays inside Cloudflare's free limits and catches up", async () => {
  const { env, ig } = await setup(GUIDE);
  const timestamp = new Date(Date.now() + 5000).toISOString();
  ig.comments["111"] = Array.from({ length: 20 }, (_, i) => ({ id: "c" + i, text: "guide", username: "p" + i, timestamp }));
  for (let i = 0; i < 5; i++) {
    env.counts.db = 0;
    ig.calls = 0;
    await cron(env);
    assert.ok(env.counts.db < 50, `database calls: ${env.counts.db}`);
    assert.ok(ig.calls < 50, `network calls: ${ig.calls}`);
  }
  assert.equal(ig.sent.length, 40);
});

test("the most specific rule wins", async () => {
  const { env, ig } = await setup({ ...GUIDE, name: "all", dm: "", replies: "all" });
  await call(env, "/rule", { form: { ...GUIDE, name: "one", media_id: "111", dm: "", replies: "one" } });
  await push(env, comment("1", "guide"));
  assert.equal(ig.sent[0].body.message, "one");
});

test("webhooks need a valid signature; the handshake needs the right token", async () => {
  const { env, ig } = await setup(GUIDE);
  const body = JSON.stringify({ entry: [{ changes: [{ field: "comments", value: comment("1", "guide") }] }] });
  for (const sig of [undefined, "sha256=", "sha256=zz", "sha256=" + "0".repeat(64)])
    assert.equal((await call(env, "/webhook", { body, headers: sig ? { "x-hub-signature-256": sig } : {} })).status, 401);
  assert.equal(ig.sent.length, 0);
  const token = /verify token<br><code>(\w+)/.exec(await (await call(env, "/")).text())[1];
  const hs = (t) => call(env, `/webhook?hub.mode=subscribe&hub.verify_token=${t}&hub.challenge=42`);
  assert.equal(await (await hs(token)).text(), "42");
  assert.equal((await hs("wrong")).status, 403);
});

test("the dashboard needs the password, and other sites can't submit its forms", async () => {
  const env = makeEnv();
  fakeInstagram();
  assert.equal((await call(env, "/login", { form: { password: "wrong" } })).status, 401);
  assert.equal((await call(env, "/rule", { form: GUIDE })).headers.get("location"), "/");
  env.cookie = "session=9999999999." + "0".repeat(64);
  assert.equal((await call(env, "/rule")).headers.get("location"), "/");
  await login(env);
  assert.equal((await call(env, "/rule", { form: GUIDE, headers: { origin: "https://evil.test" } })).status, 403);
  assert.match(decodeURIComponent((await call(env, "/callback?code=x&state=1.2")).headers.get("location")), /expired/);
});

test("comment text can't inject HTML into the dashboard", async () => {
  const { env } = await setup(GUIDE);
  await push(env, comment("1", "guide <script>alert(1)</script>"));
  const html = await (await call(env, "/")).text();
  assert.ok(!html.includes("<script>") && html.includes("&#60;script&#62;"));
});

test("the token renews when it is close to expiring", async () => {
  const { env } = await setup(GUIDE);
  env.raw.exec(`UPDATE kv SET v = '${Math.floor(Date.now() / 1000) + 86400}' WHERE k = 'token_expires'; UPDATE kv SET v = '0' WHERE k = 'token_checked'`);
  await cron(env);
  assert.equal(env.raw.prepare("SELECT v FROM kv WHERE k = 'token'").get().v, "renewed");
});

test("rules are checked before saving", () => {
  const f = (o) => readRule(new Map(Object.entries({ ...GUIDE, ...o })));
  assert.equal(f({}).error, "");
  assert.ok(f({ dm: "", replies: "" }).error);
  assert.ok(f({ replies: "x".repeat(301) }).error);
  assert.ok(f({ dm: "é".repeat(501) }).error);
});

test("missing setup is explained", async () => {
  const html = await (await call({ ...makeEnv(), IG_APP_SECRET: "" }, "/")).text();
  assert.match(html, /IG_APP_SECRET is missing/);
});
