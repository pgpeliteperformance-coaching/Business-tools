// Stand-ins for Cloudflare's database and Instagram, so tests never touch the real ones.
import { DatabaseSync } from "node:sqlite";

export const ORIGIN = "https://bot.test";

export function makeEnv() {
  const raw = new DatabaseSync(":memory:");
  const counts = { db: 0 };
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => (counts.db++, { results: raw.prepare(sql).all(...args) }),
    first: async () => (counts.db++, raw.prepare(sql).get(...args) ?? null),
    run: async () => (counts.db++, raw.prepare(sql).run(...args)),
  });
  const DB = { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.run())) };
  return { DB, raw, counts, IG_APP_ID: "123", IG_APP_SECRET: "app-secret", ADMIN_PASSWORD: "a-long-test-password" };
}

export function fakeInstagram() {
  const ig = { sent: [], comments: {}, fail: null, calls: 0 };
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
  globalThis.fetch = async (input, init = {}) => {
    ig.calls++;
    const url = new URL(input);
    const path = url.pathname.replace(/^\/v\d+\.\d+/, "");
    const bad = ig.fail?.(path);
    if (bad) return json({ error: { message: bad.message, code: bad.code } }, bad.status);
    if (path === "/oauth/access_token") return json({ access_token: "short", user_id: 17841400000000001 });
    if (path === "/access_token") return json({ access_token: "long", expires_in: 5184000 });
    if (path === "/refresh_access_token") return json({ access_token: "renewed", expires_in: 5184000 });
    if (path === "/me") return json({ user_id: "999", username: "pgp" });
    if (path === "/me/media") return json({ data: [{ id: "111", caption: "3 drills for a faster first step", timestamp: "2026-12-20T10:00:00+0000" }] });
    if (path === "/me/subscribed_apps") return json({ success: true });
    if (path.endsWith("/comments")) return json({ data: ig.comments[path.split("/")[1]] || [] });
    if (init.method === "POST") {
      ig.sent.push({ path, body: JSON.parse(init.body) });
      return json({ id: "ok" });
    }
    throw new Error("unexpected call " + path);
  };
  return ig;
}
