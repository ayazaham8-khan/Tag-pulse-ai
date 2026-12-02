// Phase 1C tests: consent, duplicate submission, version change, withdrawal,
// disconnect, headers, pages and legal text. Supabase, Etsy and D1 (node:sqlite)
// are MOCKED; any other network call fails. All values are dummies.
// Run: node --no-warnings --test tests/etsy-1c.test.mjs   (from the project root)
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import * as connectRoute from "../functions/api/etsy/connect.js";
import * as callbackRoute from "../functions/api/etsy/callback.js";
import * as statusRoute from "../functions/api/etsy/status.js";
import * as disconnectRoute from "../functions/api/etsy/disconnect.js";
import {
  ETSY_CONSENT_VERSION, hasCurrentConsent, recordConsent, withdrawConsent
} from "../functions/_shared/etsy-consent.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const M1 = read("migrations/0001_etsy_oauth.sql"), M2 = read("migrations/0002_etsy_consents.sql");
const ORIGIN = "https://tag-pulse-ai.pages.dev";
const A = "user-a", B = "user-b";
const SESSIONS = { "session-a": A, "session-b": B };
const GOOD = { confirm_account: true, accept_terms: true, consent_version: "etsy-1" };
console.warn = () => {};

let etsyCalls, onExchange, unexpected = [];
const tick = () => new Promise((r) => setImmediate(r));
beforeEach(() => { etsyCalls = 0; onExchange = null; });
globalThis.fetch = async (url, init) => {
  await tick();
  if (String(url).endsWith("supabase.co/auth/v1/user")) {
    const id = SESSIONS[String(init.headers.Authorization).slice(7)];
    return new Response(JSON.stringify({ id }), { status: id ? 200 : 401 });
  }
  if (String(url) === "https://api.etsy.com/v3/public/oauth/token") {
    const n = ++etsyCalls;
    if (onExchange) await onExchange();
    return new Response(JSON.stringify({ access_token: `55.A${n}`, refresh_token: `55.R${n}`, token_type: "Bearer", expires_in: 3600, scope: "shops_r" }));
  }
  unexpected.push(String(url));
  throw new Error("unexpected network call");
};

function makeEnv({ consentTable = true, allowed = `${A},${B}` } = {}) {
  const raw = new DatabaseSync(":memory:");
  raw.exec(M1);
  if (consentTable) raw.exec(M2);
  const exec = (s, p) => ({ meta: { changes: Number(raw.prepare(s).run(...p).changes) } });
  const stmt = (s, p = []) => ({
    bind: (...a) => stmt(s, a),
    async run() { await tick(); return exec(s, p); },
    async first() { await tick(); const r = raw.prepare(s).get(...p); return r ? { ...r } : null; },
    _x: () => exec(s, p)
  });
  const DB = { raw, prepare: (s) => stmt(s), async batch(l) { await tick(); raw.exec("BEGIN"); try { const o = l.map((x) => x._x()); raw.exec("COMMIT"); return o; } catch (e) { raw.exec("ROLLBACK"); throw e; } } };
  return { DB, ETSY_KEYSTRING: "dummy", ETSY_TOKEN_KEY_VERSION: "1", ETSY_TOKEN_KEY_V1: "ef".repeat(32), ETSY_ALLOWED_USER_IDS: allowed };
}
const rows = (env, user = A) => env.DB.raw.prepare("SELECT * FROM etsy_consents WHERE user_id = ? ORDER BY id").all(user);
const count = (env, t) => env.DB.raw.prepare("SELECT COUNT(*) n FROM " + t).get().n;
const oldRow = (env, user, version = "etsy-0", scope = "shops_r") => env.DB.raw.prepare("INSERT INTO etsy_consents (user_id, consent_version, disclosed_scopes, accepted_at) VALUES (?,?,?,1)").run(user, version, scope);

async function post(route, env, { session = "session-a", body = {}, cookie } = {}) {
  const headers = { Origin: ORIGIN, Authorization: "Bearer " + session, ...(cookie ? { Cookie: cookie } : {}) };
  const res = await route.onRequestPost({ env, request: new Request(ORIGIN + "/api/etsy/x", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }) });
  return { status: res.status, data: await res.json(), cookie: (res.headers.get("Set-Cookie") || "").split(";")[0] };
}
async function start(env, session = "session-a") {
  const r = await post(connectRoute, env, { session, body: GOOD });
  assert.equal(r.status, 200);
  return { session, cookie: r.cookie, state: new URL(r.data.authorization_url).searchParams.get("state") };
}
const finish = (env, f) => post(callbackRoute, env, { session: f.session, cookie: f.cookie, body: { state: f.state, code: "C" } });
async function connected(env, session = "session-a") {
  assert.equal((await finish(env, await start(env, session))).data.result, "connected");
}
const status = (env, body = {}, session = "session-a") => post(statusRoute, env, { body, session });

/* acceptance */
test("acceptance: stores version, shown scope and time before any redirect URL", async () => {
  const env = makeEnv();
  await start(env);
  const [row] = rows(env);
  assert.deepEqual([row.consent_version, row.disclosed_scopes, row.withdrawn_at], [ETSY_CONSENT_VERSION, "shops_r", null]);
  assert.ok(Math.abs(row.accepted_at - Date.now() / 1000) < 5);
  assert.equal((await status(env)).data.consent.current, true);
});

test("acceptance: both boxes must be literally true; nothing is stored otherwise", async () => {
  const env = makeEnv();
  for (const body of ["", "null", "x", {}, { ...GOOD, accept_terms: false }, { ...GOOD, confirm_account: undefined }, { ...GOOD, accept_terms: "true" }, { ...GOOD, confirm_account: 1 }]) {
    const r = await post(connectRoute, env, { body });
    assert.deepEqual([r.status, r.data.error], [400, "consent_required"], JSON.stringify(body));
  }
  assert.equal(count(env, "etsy_consents") + count(env, "etsy_oauth_states"), 0);
});

test("acceptance: outdated or missing version is refused", async () => {
  const env = makeEnv();
  for (const consent_version of ["etsy-0", "etsy-2", "", undefined]) {
    const r = await post(connectRoute, env, { body: { ...GOOD, consent_version } });
    assert.deepEqual([r.status, r.data], [409, { error: "consent_outdated" }]);
  }
  assert.equal(count(env, "etsy_consents") + count(env, "etsy_oauth_states"), 0);
});

test("acceptance: user id comes from the session, never from the body", async () => {
  const env = makeEnv();
  await post(connectRoute, env, { session: "session-b", body: { ...GOOD, user_id: A, userId: A } });
  assert.equal(rows(env, A).length, 0);
  assert.equal(rows(env, B).length, 1);
});

test("acceptance: non-allowlisted or signed-out users record nothing", async () => {
  const env = makeEnv({ allowed: B });
  assert.equal((await post(connectRoute, env, { body: GOOD })).status, 403);
  assert.equal((await post(connectRoute, env, { session: "none", body: GOOD })).status, 401);
  assert.equal(count(env, "etsy_consents"), 0);
});

/* duplicates */
test("duplicate: repeat and simultaneous submissions keep one row and its first time", async () => {
  const env = makeEnv();
  await recordConsent(env.DB, { userId: A, now: 100 });
  await recordConsent(env.DB, { userId: A, now: 200 });
  await Promise.all([1, 2, 3].map(() => post(connectRoute, env, { body: GOOD })));
  assert.equal(rows(env).length, 1);
  assert.equal(rows(env)[0].accepted_at, 100);
  assert.equal(count(env, "etsy_oauth_states"), 1);
});

test("duplicate: the database itself rejects a second active row", () => {
  const env = makeEnv();
  oldRow(env, A);
  assert.throws(() => oldRow(env, A), /UNIQUE/);
});

/* version change */
test("version change: only the current version and scope are valid", async () => {
  const env = makeEnv();
  oldRow(env, A, "etsy-0");
  oldRow(env, A, "etsy-2");
  oldRow(env, B, "etsy-1", "email_r");
  assert.equal(await hasCurrentConsent(env.DB, A), false);
  assert.equal(await hasCurrentConsent(env.DB, B), false);
});

test("version change: old rows are preserved unchanged when the new one is accepted", async () => {
  const env = makeEnv();
  oldRow(env, A);
  const before = { ...rows(env)[0] };
  await start(env);
  assert.deepEqual({ ...rows(env)[0] }, before);
  assert.deepEqual(rows(env).map((r) => r.consent_version), ["etsy-0", "etsy-1"]);
});

test("version change: an existing connection cannot refresh until accepted again", async () => {
  const env = makeEnv();
  await connected(env);
  env.DB.raw.exec("UPDATE etsy_consents SET consent_version = 'etsy-0'"); // as left by an older release
  const tokens = env.DB.raw.prepare("SELECT refresh_token_ciphertext c FROM etsy_connections").get().c;
  const s = (await status(env, { action: "refresh" })).data;
  assert.deepEqual([s.refresh, s.consent.current, s.connection.connected], [{ result: "consent_required" }, false, true]);
  assert.equal(etsyCalls, 1);
  assert.equal(env.DB.raw.prepare("SELECT refresh_token_ciphertext c FROM etsy_connections").get().c, tokens);
  await connected(env);
  assert.equal((await status(env, { action: "refresh" })).data.refresh.result, "refreshed");
});

test("version change or missing consent during a flow: callback saves nothing", async () => {
  for (const sql of ["UPDATE etsy_consents SET consent_version = 'etsy-0'", "DELETE FROM etsy_consents", "UPDATE etsy_consents SET withdrawn_at = 1, withdrawal_reason = 'user_request'"]) {
    const env = makeEnv();
    const flow = await start(env);
    env.DB.raw.exec(sql);
    assert.equal((await finish(env, flow)).data.result, "consent_required");
    assert.equal(count(env, "etsy_connections"), 0);
  }
  assert.equal(etsyCalls, 0);
});

test("version change: scope and version are released together", async () => {
  const { ETSY_SCOPES } = await import("../functions/_shared/etsy-oauth.js");
  // Changing either one must be a deliberate edit of this pair.
  assert.deepEqual([ETSY_CONSENT_VERSION, ETSY_SCOPES], ["etsy-1", "shops_r"]);
});

/* withdrawal and disconnect */
test("disconnect: deletes tokens and flows, withdraws every active version, keeps history", async () => {
  const env = makeEnv();
  oldRow(env, A);
  await connected(env);
  await start(env);
  const r = await post(disconnectRoute, env);
  assert.deepEqual(r.data, { disconnected: true, removed: true, consent_withdrawn: true });
  assert.equal(count(env, "etsy_connections") + count(env, "etsy_oauth_states"), 0);
  assert.equal(rows(env).length, 2);
  assert.ok(rows(env).every((x) => x.withdrawn_at && x.withdrawal_reason === "disconnect"));
  assert.equal(await hasCurrentConsent(env.DB, A), false);
});

test("disconnect: repeating it changes no history", async () => {
  const env = makeEnv();
  await recordConsent(env.DB, { userId: A, now: 10 });
  await withdrawConsent(env.DB, { userId: A, now: 20 });
  assert.equal((await post(disconnectRoute, env)).data.removed, false);
  assert.equal(rows(env)[0].withdrawn_at, 20);
});

test("re-acceptance after withdrawal adds a new row", async () => {
  const env = makeEnv();
  await connected(env);
  await post(disconnectRoute, env);
  await connected(env);
  assert.equal(rows(env).length, 2);
  assert.ok(rows(env)[0].withdrawn_at);
  assert.equal(rows(env)[1].withdrawn_at, null);
});

test("disconnect: only affects the signed-in user", async () => {
  const env = makeEnv();
  await connected(env);
  await start(env, "session-b");
  await post(disconnectRoute, env, { session: "session-b", body: { user_id: A } });
  assert.equal(await hasCurrentConsent(env.DB, A), true);
  assert.equal(await hasCurrentConsent(env.DB, B), false);
  assert.equal(count(env, "etsy_connections"), 1);
});

test("disconnect: works for a user removed from the allowlist", async () => {
  const env = makeEnv();
  await connected(env);
  env.ETSY_ALLOWED_USER_IDS = "";
  assert.equal((await post(disconnectRoute, env)).status, 200);
  assert.equal(count(env, "etsy_connections"), 0);
  assert.equal(await hasCurrentConsent(env.DB, A), false);
});

test("disconnect during the token exchange: nothing saved, consent withdrawn", async () => {
  const env = makeEnv();
  const flow = await start(env);
  onExchange = () => post(disconnectRoute, env);
  assert.equal((await finish(env, flow)).data.result, "cancelled");
  assert.equal(count(env, "etsy_connections"), 0);
  assert.equal(await hasCurrentConsent(env.DB, A), false);
});

test("connect racing disconnect never produces a connection without consent", async () => {
  for (let delay = 0; delay < 8; delay++) {
    const env = makeEnv();
    const pending = post(connectRoute, env, { body: GOOD });
    for (let i = 0; i < delay; i++) await tick();
    await post(disconnectRoute, env);
    const r = await pending;
    if (r.status !== 200) continue;
    const state = new URL(r.data.authorization_url).searchParams.get("state");
    await finish(env, { session: "session-a", cookie: r.cookie, state });
    if (count(env, "etsy_connections")) assert.equal(await hasCurrentConsent(env.DB, A), true, "delay " + delay);
  }
});

test("withdrawal failure: tokens are still deleted, error is reported, retry succeeds", async () => {
  const env = makeEnv();
  await connected(env);
  env.DB.raw.exec("CREATE TRIGGER stop BEFORE UPDATE ON etsy_consents BEGIN SELECT RAISE(ABORT, 'x'); END");
  const r = await post(disconnectRoute, env);
  assert.deepEqual([r.status, r.data], [500, { error: "etsy_consent_withdraw_failed", disconnected: true }]);
  assert.equal(count(env, "etsy_connections"), 0);
  env.DB.raw.exec("DROP TRIGGER stop");
  assert.equal((await post(disconnectRoute, env)).status, 200);
  assert.equal(await hasCurrentConsent(env.DB, A), false);
});

test("migration missing: connect and status fail closed, disconnect still removes tokens", async () => {
  const env = makeEnv({ consentTable: false });
  assert.equal((await post(connectRoute, env, { body: GOOD })).status, 500);
  assert.equal(count(env, "etsy_oauth_states"), 0);
  assert.equal((await status(env)).status, 500);
  assert.equal((await post(disconnectRoute, env)).data.disconnected, true);
});

/* migration */
test("migration: repeatable, additive, constraints and documented rollback SQL", async () => {
  assert.doesNotMatch(M2.replace(/--.*$/gm, ""), /\b(DROP|ALTER|DELETE|UPDATE|INSERT)\b|etsy_connections|etsy_oauth_states/i);
  const env = makeEnv();
  await recordConsent(env.DB, { userId: A });
  env.DB.raw.exec(M2);
  assert.equal(rows(env).length, 1);
  assert.throws(() => env.DB.raw.exec("UPDATE etsy_consents SET withdrawn_at = 1"), /CHECK/);
  assert.throws(() => oldRow(env, ""), /CHECK/);
  env.DB.raw.exec(read("docs/etsy-1c-order.md").match(/UPDATE etsy_consents[\s\S]*?;/)[0]);
  assert.equal(rows(env)[0].withdrawal_reason, "rollback");
});

/* pages, headers, legal text */
const NOTICE = "The term 'Etsy' is a trademark of Etsy, Inc. This Application uses Etsy's API, but is not endorsed or certified by Etsy.";
const PIN = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.2/dist/umd/supabase.js";
const text = (p) => read(p).replace(/<[^>]+>/g, "");

test("pages: notice shown and Supabase pinned to one exact version", () => {
  for (const p of ["public/index.html", "public/etsy-connect/index.html", "public/terms/index.html"]) assert.ok(read(p).includes(NOTICE), p);
  for (const p of ["public/index.html", "public/etsy-connect/index.html"]) {
    assert.deepEqual([...read(p).matchAll(/src="([^"]*supabase-js[^"]*)"/g)].map((m) => m[1]), [PIN], p);
  }
});

test("connect page: CSP compatible, unticked boxes, matching version, honest identity wording", () => {
  const html = read("public/etsy-connect/index.html"), js = read("public/etsy-connect/etsy-connect.js");
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)|<style|\sstyle=|\son[a-z]+=|\bchecked\b/);
  assert.ok(html.indexOf("early.js") < html.indexOf(PIN));
  assert.equal(js.match(/CONSENT_VERSION = "([^"]+)"/)[1], ETSY_CONSENT_VERSION);
  assert.ok(html.includes("It does not identify your Etsy account."));
  assert.ok(html.includes("does not read or verify its email, username or shop name"));
  assert.ok(html.includes("No shop, listing, message or transaction data."));
  assert.doesNotMatch(js, /innerHTML|eval\(|document\.write/);
  for (const f of ["early.js", "etsy-connect.js"]) new vm.Script(read("public/etsy-connect/" + f));
  assert.equal(fs.existsSync(path.join(ROOT, "public/etsy-connect/keygen.html")), false);
});

test("headers: framing blocked everywhere; strict policy only for the Etsy page", () => {
  const blocks = Object.fromEntries(read("public/_headers").replace(/^#.*$/gm, "").trim().split(/\n\s*\n+/).map((b) => b.trim().split("\n")).filter((l) => l[0].startsWith("/")).map((l) => [l[0], l.slice(1).join("\n")]));
  assert.deepEqual(Object.keys(blocks), ["/*", "/etsy-connect/*"]);
  assert.match(blocks["/*"], /frame-ancestors 'none'/);
  assert.match(blocks["/*"], /X-Frame-Options: DENY/);
  assert.doesNotMatch(blocks["/*"], /script-src|default-src/);
  assert.ok(blocks["/etsy-connect/*"].includes(`script-src 'self' ${PIN};`));
  assert.doesNotMatch(blocks["/etsy-connect/*"], /unsafe-/);
});

test("legal: permission and actual retrieval are stated separately", () => {
  const p = text("public/privacy/index.html");
  const grant = p.indexOf("What the permission allows on Etsy"), actual = p.indexOf("What TagPulse AI currently retrieves");
  assert.ok(grant > 0 && actual > grant);
  assert.match(p.slice(grant, actual), /Granting it gives our application permission on Etsy to access/);
  assert.match(p.slice(actual), /We do not currently retrieve any shop, listing, message or transaction data from Etsy\./);
  assert.match(p, /do not send data obtained through Etsy.{1,8}s API to Groq/);
  assert.match(p, /__Host-tp_etsy_oauth/);
  assert.match(text("public/terms/index.html"), /does not currently retrieve or change your shop/);
});

test("main page: account popup calls the entry script, which hides unless permitted", async () => {
  const index = read("public/index.html");
  assert.ok(index.includes('id="etsyAccountEntry" class="hidden"'));
  assert.ok(index.includes("window.TagPulseEtsy?.onAccountOpen(authSession?.access_token);"));
  const el = () => { const set = new Set(["hidden"]); return { textContent: "", classList: { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) } }; };
  const els = { etsyAccountEntry: el(), etsyAccountStatus: el() };
  let reply;
  const sandbox = { window: {}, document: { getElementById: (i) => els[i] }, fetch: () => reply() };
  vm.runInNewContext(read("public/etsy-integration.js"), sandbox);
  const open = sandbox.window.TagPulseEtsy.onAccountOpen;
  const ok = (data) => async () => ({ ok: true, json: async () => data });
  const hidden = () => els.etsyAccountEntry.classList.contains("hidden");
  reply = async () => ({ ok: false }); await open("t"); assert.ok(hidden());
  reply = ok({ connection: { connected: true, status: "active" }, consent: { current: false } });
  await open("t"); assert.equal(hidden(), false); assert.equal(els.etsyAccountStatus.textContent, "Etsy: consent needed");
  await open(undefined); assert.ok(hidden());
  let release; reply = () => new Promise((r) => { release = r; });
  const stale = open("old-user");
  const releaseOld = release; reply = async () => ({ ok: false }); await open("new-user");
  releaseOld({ ok: true, json: async () => ({ connection: { connected: true, status: "active" }, consent: { current: true } }) });
  await stale; assert.ok(hidden(), "a stale answer must not show");
});

test("disconnect: removes a connection saved between its delete and the withdrawal", async () => {
  const env = makeEnv();
  await connected(env);
  const saved = env.DB.raw.prepare("SELECT * FROM etsy_connections").get();
  const prepare = env.DB.prepare;
  let injected = false;
  env.DB.prepare = (sql) => {
    if (!injected && sql.startsWith("UPDATE etsy_consents")) {
      injected = true;
      const keys = Object.keys(saved);
      env.DB.raw.prepare(`INSERT OR REPLACE INTO etsy_connections (${keys}) VALUES (${keys.map(() => "?")})`).run(...Object.values(saved));
    }
    return prepare(sql);
  };
  assert.equal((await post(disconnectRoute, env)).status, 200);
  assert.ok(injected);
  assert.equal(count(env, "etsy_connections"), 0);
});

after(() => assert.deepEqual(unexpected, []));
