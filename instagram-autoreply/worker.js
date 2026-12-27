// Instagram auto-reply: answers comments publicly and/or by DM, like ManyChat's comment automation.
// One file, no dependencies. Runs on a free Cloudflare Worker with a D1 database bound as "DB".
// Uses only Meta's official "Instagram API with Instagram Login".
//
// Secrets (Worker → Settings → Variables and Secrets):
//   IG_APP_ID, IG_APP_SECRET   from Meta → your app → API setup with Instagram login
//   ADMIN_PASSWORD             you invent it, at least 16 characters

const BRAND = "PGP Strength & Conditioning";
const GRAPH = "https://graph.instagram.com";
const VERSION = "v26.0";
const SCOPES = "instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments";

const DAY = 86400;
const DM_WINDOW = 7 * DAY; // Instagram allows a DM to a commenter for 7 days, once per comment
const HOURLY_CAP = 180; // stay well under Instagram's messaging limits
const PER_RUN = 4; // Cloudflare's free plan allows ~50 database/network calls per run
const MAX_ATTEMPTS = 8;
const RATE_LIMIT_CODES = new Set([4, 17, 32, 368, 613, 80002, 80006, 80007]);

const now = () => Math.floor(Date.now() / 1000);

// ───────────────────────── database ─────────────────────────

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS rules (
     id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, keywords TEXT NOT NULL, media_id TEXT NOT NULL,
     replies TEXT NOT NULL, dm TEXT NOT NULL, enabled INTEGER NOT NULL, active_since INTEGER NOT NULL)`,
  // One row per comment we act on. The primary key is what stops double replies.
  `CREATE TABLE IF NOT EXISTS comments (
     id TEXT PRIMARY KEY, rule_id INTEGER NOT NULL, person TEXT NOT NULL, username TEXT NOT NULL, text TEXT NOT NULL,
     commented_at INTEGER NOT NULL, status TEXT NOT NULL, dm_sent INTEGER NOT NULL DEFAULT 0,
     reply_tried INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL,
     done_at INTEGER, note TEXT NOT NULL DEFAULT '')`,
  `CREATE INDEX IF NOT EXISTS comments_due ON comments (status, next_try)`,
  `CREATE INDEX IF NOT EXISTS comments_done ON comments (done_at)`,
  // One DM per person per rule, however many times they comment.
  `CREATE TABLE IF NOT EXISTS dm_claims (
     rule_id INTEGER NOT NULL, person TEXT NOT NULL, comment_id TEXT NOT NULL, PRIMARY KEY (rule_id, person))`,
];

const ready = new WeakSet();
async function ensureSchema(db) {
  if (ready.has(db)) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  ready.add(db);
}

async function kvAll(db) {
  const { results } = await db.prepare("SELECT k, v FROM kv").all();
  return Object.fromEntries(results.map((r) => [r.k, r.v]));
}
const kvPut = (db, k, v) =>
  db.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(k, String(v)).run();

const toRule = (r) => ({ ...r, keywords: JSON.parse(r.keywords), replies: JSON.parse(r.replies) });
async function getRules(db) {
  const { results } = await db.prepare("SELECT * FROM rules ORDER BY id").all();
  return results.map(toRule);
}

// ───────────────────────── crypto ─────────────────────────

const enc = new TextEncoder();
const hmacKey = (secret) =>
  crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (h) =>
  /^([0-9a-f]{2})+$/.test(h) ? new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16))) : new Uint8Array();
const sign = async (secret, text) => toHex(await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(text)));
const verify = async (secret, text, hex) =>
  crypto.subtle.verify("HMAC", await hmacKey(secret), fromHex(hex), enc.encode(text)); // constant time

/** A signed, expiring ticket: used for the login cookie and the Instagram connect round trip. */
async function makeTicket(env, purpose, ttl) {
  const exp = String(now() + ttl);
  return `${exp}.${await sign(env.ADMIN_PASSWORD, `${purpose}:${exp}`)}`;
}
async function checkTicket(env, purpose, ticket) {
  const [exp, mac] = String(ticket || "").split(".");
  if (!mac || !(Number(exp) > now())) return false;
  return verify(env.ADMIN_PASSWORD, `${purpose}:${exp}`, mac);
}
/** The webhook verify token is derived from the password, so there is one less thing to invent. */
const verifyToken = async (env) => (await sign(env.ADMIN_PASSWORD, "webhook-verify-token")).slice(0, 32);

// ───────────────────────── Instagram API ─────────────────────────

class IgError extends Error {
  constructor(message, status, code) {
    super(message);
    this.rateLimited = status === 429 || RATE_LIMIT_CODES.has(code);
  }
}

async function ig(token, method, path, { query = {}, body } = {}) {
  const url = new URL(`${GRAPH}/${VERSION}${path}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const res = await fetch(url.toString(), {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return readJson(res);
}

async function readJson(res) {
  const text = await res.text();
  let data = {};
  try {
    // Instagram ids can be bare numbers too big for JavaScript; quote them before parsing.
    data = JSON.parse(text.replace(/"(user_id|id)"\s*:\s*(\d+)/g, '"$1":"$2"'));
  } catch {}
  if (!res.ok || data.error) {
    const e = data.error || {};
    throw new IgError(e.message || data.error_message || `Instagram answered HTTP ${res.status}`, res.status, e.code);
  }
  return data;
}

// ───────────────────────── matching ─────────────────────────

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole-word match in any language: "guide" matches "GUIDE!!" but not "guided". */
export function hasKeyword(text, keyword) {
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(keyword)}(?![\\p{L}\\p{N}_])`, "iu").test(text);
}

/** The most specific live rule wins: this post before all posts, keyword before "any comment". */
export function pickRule(rules, c) {
  const hits = rules.filter((r) => {
    if (!r.enabled || c.at < r.active_since) return false;
    if (r.media_id && r.media_id !== c.mediaId) return false;
    // "Any comment" rules stay out of conversations between followers in a thread.
    if (!r.keywords.length) return !c.isThreadReply;
    return r.keywords.some((k) => hasKeyword(c.text, k));
  });
  const score = (r) => (r.media_id ? 2 : 0) + (r.keywords.length ? 1 : 0);
  return hits.sort((a, b) => score(b) - score(a) || a.id - b.id)[0];
}

const fill = (text, username) => text.replaceAll("{username}", username || "there");
const pickOne = (list, seed) => {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return list[h % list.length];
};

// ───────────────────────── engine ─────────────────────────

const isOwn = (kv, c) => c.personId === kv.ig_user_id || (!!c.username && c.username === kv.ig_username);

/** Save the comments a rule matches. Saving the same comment twice does nothing. */
async function enqueue(db, kv, rules, list) {
  const stmts = [];
  for (const c of list) {
    if (!c.id || isOwn(kv, c)) continue;
    const rule = pickRule(rules, c);
    if (!rule) continue;
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO comments (id, rule_id, person, username, text, commented_at, status, next_try)
           VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)`,
        )
        .bind(c.id, rule.id, c.username || c.personId || c.id, c.username, c.text.slice(0, 500), c.at, now()),
    );
  }
  if (stmts.length) await db.batch(stmts);
}

/** Answer comments that are waiting. */
async function drain(db, kv, rules) {
  if (!kv.token || Number(kv.token_expires) <= now() || Number(kv.paused_until || 0) > now()) return;
  const { n } = await db
    .prepare("SELECT COUNT(*) AS n FROM comments WHERE done_at > ? AND status = 'done'")
    .bind(now() - 3600)
    .first();
  const room = Math.min(PER_RUN, HOURLY_CAP - n);
  if (room <= 0) return;

  // Claiming also covers a run that died half way: its rows become due again after 10 minutes.
  const { results } = await db
    .prepare(
      `UPDATE comments SET status = 'working', next_try = ? WHERE id IN (
         SELECT id FROM comments WHERE status IN ('queued', 'working') AND next_try <= ? ORDER BY next_try LIMIT ?)
       RETURNING *`,
    )
    .bind(now() + 600, now(), room)
    .all();

  let paused = false;
  for (const row of results) {
    if (paused) {
      await db.prepare("UPDATE comments SET status = 'queued', next_try = ? WHERE id = ?").bind(now() + 3600, row.id).run();
      continue;
    }
    paused = await answer(db, kv, rules.find((r) => r.id === row.rule_id), row);
  }
}

/** Answer one comment. Returns true when Instagram asked us to slow down. */
async function answer(db, kv, rule, row) {
  const finish = (status, note = "") =>
    db.prepare("UPDATE comments SET status = ?, note = ?, done_at = ? WHERE id = ?").bind(status, note.slice(0, 300), now(), row.id).run();

  if (!rule || !rule.enabled) return void (await finish("skipped", "Rule was turned off"));

  // 1. The DM goes first, so we never say "sent you a DM" publicly when it wasn't sent.
  if (rule.dm && !row.dm_sent) {
    if (now() - row.commented_at > DM_WINDOW) return void (await finish("failed", "Older than Instagram's 7-day limit for DMs"));
    await db
      .prepare("INSERT OR IGNORE INTO dm_claims (rule_id, person, comment_id) VALUES (?, ?, ?)")
      .bind(rule.id, row.person, row.id)
      .run();
    const claim = await db
      .prepare("SELECT comment_id FROM dm_claims WHERE rule_id = ? AND person = ?")
      .bind(rule.id, row.person)
      .first();
    if (claim.comment_id !== row.id) return void (await finish("skipped", "Already got this DM"));

    try {
      await ig(kv.token, "POST", "/me/messages", {
        body: { recipient: { comment_id: row.id }, message: { text: fill(rule.dm, row.username) } },
      });
    } catch (e) {
      const attempts = row.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) {
        await db.prepare("DELETE FROM dm_claims WHERE rule_id = ? AND comment_id = ?").bind(rule.id, row.id).run();
        await finish("failed", e.message);
      } else {
        const wait = e.rateLimited ? 3600 : Math.min(300 * 2 ** row.attempts, 6 * 3600);
        await db
          .prepare("UPDATE comments SET status = 'queued', attempts = ?, next_try = ?, note = ? WHERE id = ?")
          .bind(attempts, now() + wait, e.message.slice(0, 300), row.id)
          .run();
      }
      if (e.rateLimited) await kvPut(db, "paused_until", now() + 3600);
      return !!e.rateLimited;
    }
    await db.prepare("UPDATE comments SET dm_sent = 1 WHERE id = ?").bind(row.id).run();
  }

  // 2. The public reply is tried once only: a repeat could post the same reply twice.
  if (rule.replies.length && !row.reply_tried) {
    await db.prepare("UPDATE comments SET reply_tried = 1 WHERE id = ?").bind(row.id).run();
    try {
      await ig(kv.token, "POST", `/${encodeURIComponent(row.id)}/replies`, {
        body: { message: fill(pickOne(rule.replies, row.id), row.username) },
      });
    } catch (e) {
      await finish(rule.dm ? "done" : "failed", `Public reply failed: ${e.message}`);
      if (e.rateLimited) await kvPut(db, "paused_until", now() + 3600);
      return !!e.rateLimited;
    }
  }
  await finish("done");
  return false;
}

/** Safety net: read recent comments in case Instagram's instant notification was missed. */
async function poll(db, kv, rules) {
  const live = rules.filter((r) => r.enabled);
  if (!live.length) return;
  const media = new Set(live.map((r) => r.media_id).filter(Boolean));
  if (live.some((r) => !r.media_id)) {
    const recent = await ig(kv.token, "GET", "/me/media", { query: { fields: "id", limit: "5" } });
    for (const m of recent.data || []) media.add(m.id);
  }
  // At most 6 posts a minute, taking turns when there are more.
  const all = [...media];
  const start = all.length > 6 ? (Math.floor(now() / 60) * 6) % all.length : 0;
  const turn = [...all.slice(start), ...all.slice(0, start)].slice(0, 6);
  const found = [];
  let error = "";
  for (const mediaId of turn) {
    try {
      const page = await ig(kv.token, "GET", `/${encodeURIComponent(mediaId)}/comments`, {
        query: { fields: "id,text,timestamp,username,from", limit: "50" },
      });
      for (const c of page.data || []) found.push(fromApi(c, mediaId));
    } catch (e) {
      error = e.message;
    }
  }
  const { results } = await db
    .prepare("SELECT id FROM comments WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(found.map((c) => c.id)))
    .all();
  const seen = new Set(results.map((r) => r.id));
  const fresh = found.filter((c) => !seen.has(c.id) && !isOwn(kv, c) && pickRule(rules, c));
  await enqueue(db, kv, rules, fresh.slice(0, 8)); // the rest are picked up next minute
  if (error) throw new Error(error);
}

const fromApi = (c, mediaId) => ({
  id: c.id,
  text: c.text || "",
  mediaId,
  username: c.username || c.from?.username || "",
  personId: c.from?.id || "",
  at: c.timestamp ? Math.floor(Date.parse(c.timestamp.replace(/\+0000$/, "Z")) / 1000) : now(),
  isThreadReply: false,
});

async function refreshToken(db, kv) {
  const left = Number(kv.token_expires) - now();
  if (left <= 0 || left > 30 * DAY || now() - Number(kv.token_checked || 0) < DAY) return;
  await kvPut(db, "token_checked", now());
  const url = `${GRAPH}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(kv.token)}`;
  const t = await readJson(await fetch(url));
  await kvPut(db, "token", t.access_token);
  await kvPut(db, "token_expires", now() + Number(t.expires_in));
  kv.token = t.access_token;
}

async function everyMinute(env) {
  const db = env.DB;
  await ensureSchema(db);
  const kv = await kvAll(db);
  if (!kv.token || Number(kv.token_expires) <= now()) return;
  const errors = [];
  const attempt = async (fn) => {
    try {
      await fn();
    } catch (e) {
      errors.push(e.message);
    }
  };
  const rules = await getRules(db);
  await attempt(() => refreshToken(db, kv));
  if (Number(kv.paused_until || 0) <= now()) await attempt(() => poll(db, kv, rules));
  await attempt(() => drain(db, kv, rules));
  await kvPut(db, "last_check", now());
  const error = errors.join(" · ").slice(0, 300);
  if (error !== (kv.last_error || "")) await kvPut(db, "last_error", error);
}

// ───────────────────────── webhook ─────────────────────────

async function webhook(req, env, ctx, url) {
  if (req.method === "GET") {
    const q = url.searchParams;
    const ok = q.get("hub.mode") === "subscribe" && q.get("hub.verify_token") === (await verifyToken(env));
    return ok ? new Response(q.get("hub.challenge") || "") : new Response("Forbidden", { status: 403 });
  }
  const raw = await req.text();
  const sig = (req.headers.get("x-hub-signature-256") || "").replace(/^sha256=/, "");
  if (!(await verify(env.IG_APP_SECRET, raw, sig))) return new Response("Bad signature", { status: 401 });

  const list = [];
  for (const entry of JSON.parse(raw).entry || []) {
    for (const change of entry.changes || []) {
      if (change.field !== "comments") continue;
      const v = change.value || {};
      list.push({
        id: v.id,
        text: v.text || "",
        mediaId: v.media?.id || "",
        username: v.from?.username || "",
        personId: v.from?.id || "",
        at: now(),
        isThreadReply: !!v.parent_id,
      });
    }
  }
  if (list.length) {
    // Save first, then answer Instagram, then send. If sending dies, the every-minute job finishes it.
    await ensureSchema(env.DB);
    const kv = await kvAll(env.DB);
    const rules = await getRules(env.DB);
    await enqueue(env.DB, kv, rules, list);
    ctx.waitUntil(
      (async () => {
        await kvPut(env.DB, "last_webhook", now());
        await drain(env.DB, kv, rules);
      })().catch((e) => console.error(e.message)),
    );
  }
  return new Response("ok");
}

// ───────────────────────── connecting Instagram ─────────────────────────

async function connect(env, url) {
  const to = new URL("https://www.instagram.com/oauth/authorize");
  to.searchParams.set("client_id", env.IG_APP_ID.trim());
  to.searchParams.set("redirect_uri", `${url.origin}/callback`);
  to.searchParams.set("response_type", "code");
  to.searchParams.set("scope", SCOPES);
  to.searchParams.set("state", await makeTicket(env, "connect", 3600));
  return redirect(to.toString());
}

async function callback(env, url) {
  if (!(await checkTicket(env, "connect", url.searchParams.get("state"))))
    return back("That connection link expired. Click Connect Instagram again.", true);
  const code = url.searchParams.get("code");
  if (!code) return back(url.searchParams.get("error_description") || "Instagram didn't give permission.", true);
  try {
    const short = await readJson(
      await fetch("https://api.instagram.com/oauth/access_token", {
        method: "POST",
        body: new URLSearchParams({
          client_id: env.IG_APP_ID.trim(),
          client_secret: env.IG_APP_SECRET.trim(),
          grant_type: "authorization_code",
          redirect_uri: `${url.origin}/callback`,
          code,
        }),
      }),
    );
    const first = short.data?.[0] || short;
    const q = new URLSearchParams({
      grant_type: "ig_exchange_token",
      client_secret: env.IG_APP_SECRET.trim(),
      access_token: first.access_token,
    });
    const long = await readJson(await fetch(`${GRAPH}/access_token?${q}`));
    const me = await ig(long.access_token, "GET", "/me", { query: { fields: "user_id,username" } });
    const save = { token: long.access_token, token_expires: now() + Number(long.expires_in || 60 * DAY), token_checked: now(), ig_user_id: me.user_id || me.id, ig_username: me.username, paused_until: 0, last_error: "" };
    for (const [k, v] of Object.entries(save)) await kvPut(env.DB, k, v);
  } catch (e) {
    return back(`Instagram refused the connection: ${e.message}`, true);
  }
  return subscribe(env, "Instagram connected");
}

/** Tells Instagram to notify this Worker about the account's comments. */
async function subscribe(env, prefix = "Done") {
  const kv = await kvAll(env.DB);
  try {
    await ig(kv.token, "POST", "/me/subscribed_apps", { query: { subscribed_fields: "comments" } });
    return back(`${prefix}. Instant notifications are on.`);
  } catch (e) {
    return back(`${prefix}, but instant notifications failed (${e.message}). Comments are still checked every minute.`, true);
  }
}

// ───────────────────────── saving rules ─────────────────────────

const lines = (s) => String(s || "").split("\n").map((x) => x.trim()).filter(Boolean);

export function readRule(form) {
  const rule = {
    name: String(form.get("name") || "").trim().slice(0, 80) || "Untitled rule",
    keywords: String(form.get("keywords") || "").split(/[,\n]/).map((x) => x.trim()).filter(Boolean),
    media_id: String(form.get("media_id") || "").replace(/[^0-9]/g, ""),
    replies: lines(form.get("replies")),
    dm: String(form.get("dm") || "").replace(/\r\n/g, "\n").trim(),
  };
  // Measure with the longest possible username (30 characters) filled in.
  const filled = (t) => fill(t, "x".repeat(30));
  let error = "";
  if (!rule.replies.length && !rule.dm) error = "Write a public reply, a DM, or both.";
  else if (rule.replies.some((r) => filled(r).length > 300)) error = "Each public reply must be under 300 characters.";
  else if (enc.encode(filled(rule.dm)).length > 1000) error = "The DM is too long. Instagram allows about 1,000 characters.";
  return { rule, error };
}

async function saveRule(db, form) {
  const id = Number(form.get("id")) || 0;
  const { rule: r, error } = readRule(form);
  if (error) return { rule: { id, ...r }, error };
  const values = [r.name, JSON.stringify(r.keywords), r.media_id, JSON.stringify(r.replies), r.dm, now()];
  // active_since = now: a new or changed rule never answers older comments.
  if (id)
    await db.prepare("UPDATE rules SET name = ?, keywords = ?, media_id = ?, replies = ?, dm = ?, active_since = ? WHERE id = ?").bind(...values, id).run();
  else
    await db.prepare("INSERT INTO rules (name, keywords, media_id, replies, dm, active_since, enabled) VALUES (?, ?, ?, ?, ?, ?, 1)").bind(...values).run();
  return {};
}

// ───────────────────────── pages ─────────────────────────

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const ago = (t) => {
  const s = now() - Number(t || 0);
  if (!t) return "never";
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  return s < 2 * DAY ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / DAY)} days ago`;
};
const redirect = (to, headers = {}) => new Response(null, { status: 303, headers: { location: to, ...headers } });
const back = (msg, bad) => redirect(`/?${bad ? "err" : "ok"}=${encodeURIComponent(msg.slice(0, 400))}`);

const CSS = `
:root{color-scheme:dark;--bg:#0e0f11;--card:#17191c;--line:#2a2d32;--text:#f1efe9;--dim:#a3a19a;--gold:#d9b878;--bad:#f08a7c;--ok:#8fcf9f}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif}
main{max-width:720px;margin:auto;padding:28px 18px 80px}h1{font-size:24px;margin:0}h2{font-size:18px;margin:36px 0 12px}
a{color:var(--gold)}p{margin:8px 0}.dim{color:var(--dim);font-size:14px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:12px 0}
.row{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}.row form{margin:0}
label{display:block;font-weight:600;margin:18px 0 6px}label .dim{font-weight:400;display:block}
input,textarea,select{width:100%;padding:11px 12px;border-radius:8px;border:1px solid #44484f;background:#0b0c0e;color:var(--text);font:inherit}
textarea{min-height:110px;resize:vertical}button,.btn{display:inline-block;min-height:44px;padding:9px 16px;border-radius:8px;border:1px solid #44484f;background:none;color:var(--text);font:inherit;font-weight:600;cursor:pointer;text-decoration:none}
.main{background:var(--gold);border-color:var(--gold);color:#17130a}:focus-visible{outline:2px solid var(--gold);outline-offset:2px}
.msg{border-left:3px solid var(--ok);padding:10px 14px;background:var(--card);margin:16px 0}.msg.bad{border-color:var(--bad)}
.quote{white-space:pre-wrap;overflow-wrap:anywhere}code{overflow-wrap:anywhere;background:#0b0c0e;padding:2px 6px;border-radius:5px}.s-done{color:var(--ok)}.s-failed{color:var(--bad)}`;

function page(title, body, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><main>${body}</main></body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "same-origin",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      },
    },
  );
}
const notice = (text, bad) => (text ? `<div class="msg${bad ? " bad" : ""}" role="status">${esc(text)}</div>` : "");

const LEGAL = {
  "/privacy": ["Privacy policy", `<p>${esc(BRAND)} uses this private tool to answer comments on its own Instagram posts.</p><p>When your comment triggers a reply, we store your username, the comment and whether a reply was sent, so that nobody is messaged twice. We don't sell this data or share it with anyone. It is kept in our own database, and processed by Instagram (Meta) and our hosting provider, Cloudflare.</p><p>To have it removed, see <a href="/data-deletion">data deletion</a>.</p>`],
  "/terms": ["Terms", `<p>This tool sends automated replies from ${esc(BRAND)} to people who comment on its Instagram posts. Replies are for information only and are not medical advice. You can stop receiving them by not commenting, or by blocking or restricting the account on Instagram.</p>`],
  "/data-deletion": ["Data deletion", `<p>To have your data deleted, send ${esc(BRAND)} a direct message on Instagram saying "delete my data" from the account that commented. We'll delete your username and comments from this tool within 30 days.</p>`],
};

const loginPage = (error) =>
  page("Sign in", `<h1>Instagram auto-reply</h1>${notice(error, true)}<form method="post" action="/login"><label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required autofocus><p><button class="main">Sign in</button></p></form>`, error ? 401 : 200);

async function home(env, url) {
  const db = env.DB;
  const [kv, rules, recent] = [
    await kvAll(db),
    await getRules(db),
    (await db.prepare("SELECT c.*, r.name AS rule FROM comments c LEFT JOIN rules r ON r.id = c.rule_id ORDER BY c.commented_at DESC LIMIT 30").all()).results,
  ];
  const connected = kv.token && Number(kv.token_expires) > now();
  const status = connected
    ? `<div class="card"><div class="row"><strong>@${esc(kv.ig_username)}</strong><a class="btn" href="/connect">Reconnect</a></div>
       <p class="dim">Last checked for comments: ${ago(kv.last_check)}. Last instant notification: ${ago(kv.last_webhook)}. Connection renews itself (valid until ${new Date(kv.token_expires * 1000).toISOString().slice(0, 10)}).</p></div>
       ${kv.last_check ? "" : notice("The every-minute check hasn't run yet. Add the Cron Trigger (setup step 2) if this stays here for more than a few minutes.", true)}`
    : `<div class="card"><p><strong>${kv.token ? "The Instagram connection has expired" : "Instagram isn't connected yet"}</strong></p><p><a class="btn main" href="/connect">Connect Instagram</a></p></div>`;
  const words = (r) => (r.keywords.length ? r.keywords.map((k) => `“${esc(k)}”`).join(", ") : "Any comment");
  const ruleCards = rules
    .map(
      (r) => `<div class="card"><div class="row"><strong>${esc(r.name)}</strong><span class="${r.enabled ? "s-done" : "dim"}">${r.enabled ? "On" : "Off"}</span></div>
      <p class="dim">${words(r)} on ${r.media_id ? "one post" : "all posts"} → ${[r.dm && "DM", r.replies.length && "public reply"].filter(Boolean).join(" + ")}</p>
      <div class="row" style="justify-content:flex-start"><a class="btn" href="/rule?id=${r.id}">Edit</a>
      <form method="post" action="/toggle"><input type="hidden" name="id" value="${r.id}"><button>Turn ${r.enabled ? "off" : "on"}</button></form></div></div>`,
    )
    .join("");
  const label = { done: "Answered", failed: "Failed", skipped: "Skipped", queued: "Waiting", working: "Sending" };
  const activity = recent
    .map(
      (c) => `<div class="card"><div class="row"><strong>${esc(c.username || "Someone")}</strong><span class="s-${esc(c.status)}">${label[c.status]}</span></div>
      <p class="quote">${esc(c.text)}</p><p class="dim">${ago(c.commented_at)} · ${esc(c.rule || "deleted rule")}${c.note ? ` · ${esc(c.note)}` : ""}</p></div>`,
    )
    .join("");
  return page(
    "Instagram auto-reply",
    `<h1>Instagram auto-reply</h1>${notice(url.searchParams.get("ok"))}${notice(url.searchParams.get("err"), true)}
    ${notice(kv.last_error && `Last check had a problem: ${kv.last_error}`, true)}
    ${notice(Number(kv.paused_until) > now() && "Instagram asked for a slower pace. Replies restart by themselves within the hour.", true)}
    ${status}
    <div class="row"><h2>Rules</h2><a class="btn main" href="/rule">New rule</a></div>
    ${ruleCards || `<p class="dim">No rules yet. A rule says which comments to answer and what to send.</p>`}
    ${rules.length ? `<form method="post" action="/try"><label for="t">Try a comment <span class="dim">Shows which rule would answer on any post. Nothing is sent.</span></label><div class="row" style="flex-wrap:nowrap"><input id="t" name="text" required placeholder="guide please!"><button>Try</button></div></form>` : ""}
    <h2>Recent comments</h2>${activity || `<p class="dim">Comments that match a rule show up here.</p>`}
    <h2>Values for Meta</h2><div class="card"><p>Redirect URL<br><code>${esc(url.origin)}/callback</code></p><p>Webhook callback URL<br><code>${esc(url.origin)}/webhook</code></p><p>Webhook verify token<br><code>${await verifyToken(env)}</code></p>
    <p>Privacy, terms and data deletion<br><code>${esc(url.origin)}/privacy</code><br><code>${esc(url.origin)}/terms</code><br><code>${esc(url.origin)}/data-deletion</code></p>
    ${connected ? `<form method="post" action="/subscribe"><button>Turn on instant notifications again</button></form>` : ""}</div>
    <form method="post" action="/logout"><button>Sign out</button></form>`,
  );
}

async function rulePage(env, rule, error) {
  const kv = await kvAll(env.DB);
  let posts = [];
  let postsNote = "";
  if (kv.token) {
    try {
      posts = (await ig(kv.token, "GET", "/me/media", { query: { fields: "id,caption,timestamp", limit: "30" } })).data || [];
    } catch (e) {
      postsNote = `Couldn't load your posts: ${e.message}`;
    }
  } else postsNote = "Connect Instagram to choose a single post.";
  const r = rule || { id: 0, name: "", keywords: [], media_id: "", replies: ["Just sent you a DM 💪", "Check your DMs, it's on its way 📩", "Done! Look in your message requests if you can't see it"], dm: "" };
  if (r.media_id && !posts.some((p) => p.id === r.media_id)) posts.unshift({ id: r.media_id, caption: "The post you chose before" });
  const options = posts
    .map((p) => `<option value="${esc(p.id)}"${p.id === r.media_id ? " selected" : ""}>${esc([p.timestamp?.slice(0, 10), (p.caption || "No caption").slice(0, 60)].filter(Boolean).join(" · "))}</option>`)
    .join("");
  return page(
    r.id ? "Edit rule" : "New rule",
    `<p><a href="/">← Back</a></p><h1>${r.id ? "Edit rule" : "New rule"}</h1>${notice(error, true)}${notice(postsNote, true)}
    <form method="post" action="/rule"><input type="hidden" name="id" value="${r.id}">
    <label for="n">Name <span class="dim">Only you see this.</span></label><input id="n" name="name" value="${esc(r.name)}" placeholder="Free speed guide">
    <label for="k">Keywords <span class="dim">Separate with commas. Leave empty to answer every comment.</span></label><input id="k" name="keywords" value="${esc(r.keywords.join(", "))}" placeholder="GUIDE, SPEED">
    <label for="m">Posts</label><select id="m" name="media_id"><option value="">All posts</option>${options}</select>
    <label for="d">DM <span class="dim">Sent once per person. Paste your link in the text. {username} becomes their username. Leave empty for no DM.</span></label><textarea id="d" name="dm" placeholder="Hey {username}! Here's the guide: https://…">${esc(r.dm)}</textarea>
    <label for="r">Public replies <span class="dim">One per line. They rotate, so your comments don't look copy-pasted. Leave empty for no public reply.</span></label><textarea id="r" name="replies">${esc(r.replies.join("\n"))}</textarea>
    <p class="dim">The rule answers comments posted after you save it. Older comments are left alone.</p>
    <p><button class="main">Save rule</button></p></form>
    ${r.id ? `<form method="post" action="/delete"><input type="hidden" name="id" value="${r.id}"><button>Delete rule</button></form>` : ""}`,
    error ? 400 : 200,
  );
}

// ───────────────────────── router ─────────────────────────

function setupProblem(env) {
  if (!env.DB) return "The database isn't connected. Add a D1 binding named DB.";
  for (const k of ["IG_APP_ID", "IG_APP_SECRET", "ADMIN_PASSWORD"]) if (!env[k]) return `The secret ${k} is missing.`;
  if (env.ADMIN_PASSWORD.length < 16) return "ADMIN_PASSWORD must be at least 16 characters.";
  return "";
}

async function handle(req, env, ctx) {
  const url = new URL(req.url);
  const path = url.pathname;
  if (LEGAL[path]) return page(LEGAL[path][0], `<h1>${LEGAL[path][0]}</h1>${LEGAL[path][1]}`);
  const problem = setupProblem(env);
  if (problem) return page("Setup", `<h1>Almost there</h1>${notice(problem, true)}`, 500);
  if (path === "/webhook") return webhook(req, env, ctx, url);

  const post = req.method === "POST";
  // Forms may only be sent from this site.
  if (post && req.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
  const cookie = (name, value, age) => ({ "set-cookie": `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}` });

  if (path === "/login" && post) {
    const given = String((await req.formData()).get("password") || "");
    // Compare signatures, not the passwords themselves, so timing reveals nothing.
    if (!(await verify(env.ADMIN_PASSWORD, "login", await sign(given || "-", "login")))) return loginPage("That password isn't right.");
    return redirect("/", cookie("session", await makeTicket(env, "session", 30 * DAY), 30 * DAY));
  }
  const session = /(?:^|;\s*)session=([^;]+)/.exec(req.headers.get("cookie") || "")?.[1];
  if (!(await checkTicket(env, "session", session))) return path === "/" ? loginPage() : redirect("/");

  await ensureSchema(env.DB);
  const db = env.DB;
  if (!post) {
    if (path === "/") return home(env, url);
    if (path === "/connect") return connect(env, url);
    if (path === "/callback") return callback(env, url);
    if (path === "/rule") return rulePage(env, (await getRules(db)).find((r) => r.id === Number(url.searchParams.get("id"))));
    return page("Not found", `<h1>Page not found</h1><p><a href="/">Go to your rules</a></p>`, 404);
  }
  const form = await req.formData();
  const id = Number(form.get("id")) || 0;
  switch (path) {
    case "/rule": {
      const { rule, error } = await saveRule(db, form);
      return error ? rulePage(env, rule, error) : back("Rule saved. It's live now.");
    }
    case "/toggle":
      await db.prepare("UPDATE rules SET enabled = 1 - enabled, active_since = ? WHERE id = ?").bind(now(), id).run();
      return back("Rule updated.");
    case "/delete":
      await db.batch([db.prepare("DELETE FROM rules WHERE id = ?").bind(id), db.prepare("DELETE FROM dm_claims WHERE rule_id = ?").bind(id)]);
      return back("Rule deleted.");
    case "/try": {
      const text = String(form.get("text") || "");
      const hit = pickRule((await getRules(db)).filter((r) => !r.media_id), { text, mediaId: "", at: now() });
      return back(hit ? `“${text}” would be answered by “${hit.name}”.` : `“${text}” wouldn't get an answer from your all-posts rules.`, !hit);
    }
    case "/subscribe":
      return subscribe(env);
    case "/logout":
      return redirect("/", cookie("session", "", 0));
  }
  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(req, env, ctx) {
    try {
      return await handle(req, env, ctx);
    } catch (e) {
      console.error(e.stack || e);
      return new Response("Something went wrong. Check the Worker's logs in Cloudflare.", { status: 500 });
    }
  },
  async scheduled(_event, env) {
    if (!setupProblem(env)) await everyMinute(env);
  },
};
