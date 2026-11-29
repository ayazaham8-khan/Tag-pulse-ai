// Phase 1A tests for the Etsy OAuth foundation. MOCKED: Etsy, Supabase and D1 (node:sqlite shim).
// No network request is possible: global fetch is replaced with one that fails the test run.
// All keys and tokens below are dummy values.
// Run: node --no-warnings --test tests/etsy-oauth.test.mjs   (from the project root)
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { DatabaseSync } from "node:sqlite";

import * as cryptoLib from "../functions/_shared/etsy-crypto.js";
import * as oauth from "../functions/_shared/etsy-oauth.js";
import * as store from "../functions/_shared/etsy-store.js";
import { getVerifiedSupabaseUser } from "../functions/_shared/supabase-auth.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION = fs.readFileSync(path.join(HERE, "../migrations/0001_etsy_oauth.sql"), "utf8");

let realNetworkCalls = 0;
globalThis.fetch = async () => { realNetworkCalls++; throw new Error("real network is forbidden in tests"); };
const logs = [];
for (const k of ["log", "warn", "error"]) console[k] = (...a) => { logs.push(a.map((v) => inspect(v, { depth: 8 })).join(" ")); };

const KEY1 = "11".repeat(32), KEY2 = "22".repeat(32);
const ENV = { ETSY_TOKEN_KEY_VERSION: "1", ETSY_TOKEN_KEY_V1: KEY1 };
const NOW = 1_800_000_000;
const A = "user-aaaa", B = "user-bbbb";
const CLIENT = "dummy-keystring";

// D1 shim: prepare/bind/run/first, and batch() as one transaction.
const tick = () => new Promise((r) => setImmediate(r));
function makeDB({ failRun } = {}) {
  const raw = new DatabaseSync(":memory:");
  raw.exec(MIGRATION);
  const exec = (sql, p) => ({ success: true, meta: { changes: Number(raw.prepare(sql).run(...p).changes) } });
  const stmt = (sql, p = []) => ({
    bind: (...a) => stmt(sql, a),
    async run() { await tick(); if (failRun) failRun(sql, raw, p); return exec(sql, p); },
    async first() { await tick(); if (failRun) failRun(sql, raw, p); const r = raw.prepare(sql).get(...p); return r === undefined ? null : { ...r }; },
    _exec: () => exec(sql, p)
  });
  return {
    raw,
    prepare: (s) => stmt(s),
    async batch(list) {
      await tick();
      raw.exec("BEGIN");
      try { const out = list.map((s) => s._exec()); raw.exec("COMMIT"); return out; }
      catch (e) { raw.exec("ROLLBACK"); throw e; }
    }
  };
}
const rows = (db, table) => db.raw.prepare("SELECT * FROM " + table).all().map((r) => ({ ...r }));
const row = (db, userId = A) => db.raw.prepare("SELECT * FROM etsy_connections WHERE user_id = ?").get(userId);

const tokens = (n = 1, etsyUserId = "12345") => ({
  accessToken: `${etsyUserId}.ACCESS-${n}`, refreshToken: `${etsyUserId}.REFRESH-${n}`,
  expiresIn: 3600, etsyUserId, scopes: "shops_r"
});
const tokenBody = (n = 2, id = "12345", extra = {}) => ({
  access_token: `${id}.ACCESS-${n}`, refresh_token: `${id}.REFRESH-${n}`,
  token_type: "Bearer", expires_in: 3600, scope: "shops_r", ...extra
});
function mockFetch(reply) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    await tick();
    const r = typeof reply === "function" ? await reply(calls.length) : reply;
    if (r instanceof Error) throw r;
    return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  };
  impl.calls = calls;
  return impl;
}
const readRefresh = (db, env = ENV, userId = A) => {
  const r = row(db, userId);
  return cryptoLib.decryptSecret(env, { ciphertext: r.refresh_token_ciphertext, iv: r.refresh_token_iv, keyVersion: r.key_version }, { userId, field: "refresh_token" });
};
const refresh = (db, fetchImpl, extra = {}) =>
  store.refreshConnection(db, ENV, { userId: A, clientId: CLIENT, fetchImpl, force: true, now: NOW, ...extra });
// The real path: start a flow, consume its state, save the connection.
let flowCounter = 0;
async function beginFlow(db, userId = A, now = NOW) {
  const n = ++flowCounter;
  const input = { userId, state: "s" + n, bindingValue: "c" + n, codeVerifier: "VERIFIER-" + n, now };
  await store.saveOAuthState(db, ENV, input);
  return store.consumeOAuthState(db, ENV, { ...input });
}
async function connect(db, userId, t, now = NOW) {
  const { stateHash } = await beginFlow(db, userId, now);
  await store.saveConnection(db, ENV, { userId, stateHash, tokens: t, now });
}
async function connected(options) {
  const db = makeDB(options);
  await connect(db, A, tokens(1));
  return db;
}

/* ---------------- migration ---------------- */

test("migration: creates exactly two tables, leaves existing data alone, is re-runnable", () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec("CREATE TABLE free_users (user_id TEXT, credits_remaining INTEGER); INSERT INTO free_users VALUES ('x', 3)");
  const before = raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'free_users'").get().sql;
  raw.exec(MIGRATION);
  raw.exec(MIGRATION);
  const names = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
  assert.deepEqual(names, ["etsy_connections", "etsy_oauth_states", "free_users"]);
  assert.equal(raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'free_users'").get().sql, before);
  assert.equal(raw.prepare("SELECT credits_remaining c FROM free_users").get().c, 3);
});

test("migration: SQL has no destructive or data-changing statement", () => {
  const sql = MIGRATION.replace(/--.*$/gm, "");
  assert.doesNotMatch(sql, /\b(DROP|ALTER|DELETE|UPDATE|INSERT|REPLACE|TRUNCATE|_cf_KV)\b/i);
  const statements = sql.split(";").map((s) => s.trim()).filter(Boolean);
  assert.equal(statements.length, 2);
  for (const s of statements) assert.match(s, /^CREATE TABLE IF NOT EXISTS etsy_/);
});

/* ---------------- PKCE / URL / callback ---------------- */

test("PKCE: matches the RFC 7636 S256 test vector", async () => {
  assert.equal(await oauth.sha256Base64Url("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("PKCE: verifier is random, 43 characters, allowed alphabet; challenge matches", async () => {
  const a = await oauth.createPkcePair(), b = await oauth.createPkcePair();
  assert.match(a.codeVerifier, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a.codeVerifier, b.codeVerifier);
  assert.equal(a.codeChallenge, await oauth.sha256Base64Url(a.codeVerifier));
});

test("authorization URL: exact parameters, shops_r only, no secret or verifier", () => {
  const url = new URL(oauth.buildAuthorizationUrl({ clientId: CLIENT, state: "S", codeChallenge: "C" }));
  assert.equal(url.origin + url.pathname, "https://www.etsy.com/oauth/connect");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    response_type: "code", client_id: CLIENT, redirect_uri: "https://tag-pulse-ai.pages.dev/api/etsy/callback",
    scope: "shops_r", state: "S", code_challenge: "C", code_challenge_method: "S256"
  });
  assert.throws(() => oauth.buildAuthorizationUrl({ clientId: "", state: "S", codeChallenge: "C" }), { code: "invalid_input" });
});

test("callback: accepts a valid query, rejects bad or duplicated parameters", () => {
  const s = oauth.randomUrlToken();
  const parse = (q) => oauth.parseCallbackParams(oauth.ETSY_REDIRECT_URI + q);
  assert.deepEqual(parse(`?state=${s}&code=abc`), { ok: true, state: s, code: "abc" });
  assert.deepEqual(parse(`?state=${s}&error=access_denied&error_description=<script>`), { ok: false, reason: "denied", state: s });
  assert.equal(parse(`?state=${s}&error=other&code=abc`).ok, false);
  for (const q of ["", "?code=abc", `?state=${s}`, "?state=short&code=abc", `?state=${s}&state=${s}&code=a`,
    `?state=${s}&code=a&code=b`, `?state=${s}&code=a%20b`, `?state=${s}&code=${"a".repeat(2049)}`]) {
    assert.equal(parse(q).ok, false, q.slice(0, 40));
  }
});

test("user id: read only from a numeric token prefix", () => {
  assert.equal(oauth.parseEtsyUserId("12345.abc"), "12345");
  for (const bad of ["abc", ".abc", "12345.", "0.abc", "12a.abc", "12 .abc", undefined]) assert.equal(oauth.parseEtsyUserId(bad), null);
});

/* ---------------- encryption ---------------- */

test("crypto: round trip, fresh IV each time, no plaintext in output", async () => {
  const ctx = { userId: A, field: "access_token" };
  const one = await cryptoLib.encryptSecret(ENV, "SECRET-VALUE", ctx);
  const two = await cryptoLib.encryptSecret(ENV, "SECRET-VALUE", ctx);
  assert.notEqual(one.iv, two.iv);
  assert.notEqual(one.ciphertext, two.ciphertext);
  assert.ok(!JSON.stringify(one).includes("SECRET-VALUE"));
  assert.equal(await cryptoLib.decryptSecret(ENV, one, ctx), "SECRET-VALUE");
});

test("crypto: rejects tampering, another user, another field, wrong key", async () => {
  const ctx = { userId: A, field: "access_token" };
  const rec = await cryptoLib.encryptSecret(ENV, "v", ctx);
  const flip = (t) => (t[0] === "A" ? "B" : "A") + t.slice(1);
  const bad = { code: "decrypt_failed" };
  await assert.rejects(cryptoLib.decryptSecret(ENV, { ...rec, ciphertext: flip(rec.ciphertext) }, ctx), bad);
  await assert.rejects(cryptoLib.decryptSecret(ENV, { ...rec, iv: flip(rec.iv) }, ctx), bad);
  await assert.rejects(cryptoLib.decryptSecret(ENV, { ...rec, ciphertext: "!!!" }, ctx), bad);
  await assert.rejects(cryptoLib.decryptSecret(ENV, rec, { ...ctx, userId: B }), bad);
  await assert.rejects(cryptoLib.decryptSecret(ENV, rec, { ...ctx, field: "refresh_token" }), bad);
  await assert.rejects(cryptoLib.decryptSecret({ ...ENV, ETSY_TOKEN_KEY_V1: KEY2 }, rec, ctx), bad);
});

test("crypto: missing or malformed configuration fails closed without leaking it", async () => {
  const cases = [
    [{}, "key_missing"], [{ ETSY_TOKEN_KEY_VERSION: "1" }, "key_missing"],
    [{ ETSY_TOKEN_KEY_V1: KEY1 }, "key_missing"],
    [{ ...ENV, ETSY_TOKEN_KEY_VERSION: "v1" }, "key_invalid"],
    [{ ...ENV, ETSY_TOKEN_KEY_V1: "abcd" }, "key_invalid"],
    [{ ...ENV, ETSY_TOKEN_KEY_V1: "zz".repeat(32) }, "key_invalid"]
  ];
  for (const [env, code] of cases) {
    await assert.rejects(cryptoLib.encryptSecret(env, "PLAIN", { userId: A, field: "f" }), (e) =>
      e.code === code && !e.message.includes("PLAIN") && !e.message.includes(KEY1));
  }
});

test("crypto: rotation keeps old values readable and writes with the new key", async () => {
  const ctx = { userId: A, field: "f" };
  const old = await cryptoLib.encryptSecret(ENV, "old", ctx);
  const rotated = { ETSY_TOKEN_KEY_VERSION: "2", ETSY_TOKEN_KEY_V1: KEY1, ETSY_TOKEN_KEY_V2: KEY2 };
  assert.equal(await cryptoLib.decryptSecret(rotated, old, ctx), "old");
  assert.equal((await cryptoLib.encryptSecret(rotated, "new", ctx)).keyVersion, 2);
  await assert.rejects(cryptoLib.decryptSecret({ ETSY_TOKEN_KEY_VERSION: "2", ETSY_TOKEN_KEY_V2: KEY2 }, old, ctx), { code: "key_missing" });
});

/* ---------------- token endpoint (mocked) ---------------- */

test("exchange: sends documented form fields, no shared secret, parses response", async () => {
  const f = mockFetch({ body: tokenBody(1) });
  const result = await oauth.exchangeAuthorizationCode({ clientId: CLIENT, code: "CODE", codeVerifier: "VER", fetchImpl: f });
  assert.deepEqual(result, tokens(1));
  const { url, init } = f.calls[0];
  assert.equal(url, "https://api.etsy.com/v3/public/oauth/token");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.deepEqual(Object.keys(init.headers).sort(), ["Accept", "Content-Type"]);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(init.body)), {
    grant_type: "authorization_code", client_id: CLIENT, redirect_uri: oauth.ETSY_REDIRECT_URI, code: "CODE", code_verifier: "VER"
  });
});

test("refresh request: documented fields only", async () => {
  const f = mockFetch({ body: tokenBody(2) });
  await oauth.refreshTokens({ clientId: CLIENT, refreshToken: "R", fetchImpl: f });
  assert.deepEqual(Object.fromEntries(new URLSearchParams(f.calls[0].init.body)), { grant_type: "refresh_token", client_id: CLIENT, refresh_token: "R" });
});

test("token errors: classified safely, never echoing secrets or bodies", async () => {
  const timeout = Object.assign(new Error("x"), { name: "TimeoutError" });
  const cases = [
    [{ status: 400, body: { error: "invalid_grant", error_description: "LEAK-CODE" } }, "invalid_grant"],
    [{ status: 401, body: { error: "invalid_client" } }, "rejected"],
    [{ status: 400, body: "LEAK-HTML" }, "rejected"],
    [{ status: 302, body: "" }, "rejected"],
    [{ status: 429 }, "rate_limited"],
    [{ status: 503, body: "LEAK" }, "upstream_error"],
    [new Error("LEAK socket"), "network_error"],
    [timeout, "timeout"],
    [{ body: "not json" }, "invalid_response"],
    [{ body: tokenBody(1, "12345", { access_token: "no-prefix" }) }, "invalid_response"],
    [{ body: tokenBody(1, "12345", { refresh_token: undefined }) }, "invalid_response"],
    [{ body: tokenBody(1, "12345", { expires_in: -1 }) }, "invalid_response"],
    [{ body: tokenBody(1, "12345", { token_type: "mac" }) }, "invalid_response"]
  ];
  for (const [reply, code] of cases) {
    await assert.rejects(
      oauth.exchangeAuthorizationCode({ clientId: CLIENT, code: "LEAK-CODE", codeVerifier: "LEAK-VER", fetchImpl: mockFetch(reply) }),
      (e) => e.code === code && !/LEAK/.test(e.message + JSON.stringify(e)), code);
  }
});

/* ---------------- state storage ---------------- */

const flow = { userId: A, state: "state-A", bindingValue: "cookie-A", codeVerifier: "VERIFIER-A", now: NOW };
const consume = (db, extra = {}) => store.consumeOAuthState(db, ENV, { state: "state-A", bindingValue: "cookie-A", now: NOW + 1, ...extra });

test("state: stored hashed and encrypted; consumed exactly once", async () => {
  const db = makeDB();
  await store.saveOAuthState(db, ENV, flow);
  const dump = JSON.stringify(rows(db, "etsy_oauth_states"));
  for (const secret of ["state-A", "cookie-A", "VERIFIER-A"]) assert.ok(!dump.includes(secret));
  assert.deepEqual(await consume(db), { userId: A, codeVerifier: "VERIFIER-A", stateHash: await oauth.sha256Base64Url("state-A") });
  assert.equal(await consume(db), null);
});

test("state: two simultaneous callbacks give only one success", async () => {
  const db = makeDB();
  await store.saveOAuthState(db, ENV, flow);
  const results = await Promise.all([consume(db), consume(db)]);
  assert.equal(results.filter(Boolean).length, 1);
});

test("state: wrong cookie, unknown state or missing values fail without consuming", async () => {
  const db = makeDB();
  await store.saveOAuthState(db, ENV, flow);
  assert.equal(await consume(db, { bindingValue: "cookie-B" }), null);
  assert.equal(await consume(db, { state: "state-B" }), null);
  assert.equal(await consume(db, { bindingValue: undefined }), null);
  assert.equal(await consume(db, { state: "" }), null);
  assert.equal((await consume(db)).userId, A);
});

test("state: expires after 10 minutes and is cleaned up", async () => {
  const db = makeDB();
  await store.saveOAuthState(db, ENV, flow);
  assert.equal(await consume(db, { now: NOW + 600 }), null);
  await store.saveOAuthState(db, ENV, { ...flow, userId: B, state: "state-B", now: NOW + 601 });
  assert.deepEqual(rows(db, "etsy_oauth_states").map((r) => r.user_id), [B]);
});

test("state: newest flow replaces the same user's older one, not another user's", async () => {
  const db = makeDB();
  await store.saveOAuthState(db, ENV, flow);
  await store.saveOAuthState(db, ENV, { ...flow, userId: B, state: "state-B", bindingValue: "cookie-B" });
  await store.saveOAuthState(db, ENV, { ...flow, state: "state-A2" });
  assert.equal(await consume(db), null);
  assert.equal(rows(db, "etsy_oauth_states").length, 2);
  assert.equal((await consume(db, { state: "state-B", bindingValue: "cookie-B" })).userId, B);
});

test("state: a row reassigned to another user cannot be decrypted", async () => {
  const db = makeDB();
  await store.saveOAuthState(db, ENV, flow);
  db.raw.prepare("UPDATE etsy_oauth_states SET user_id = ?").run(B);
  await assert.rejects(consume(db), { code: "decrypt_failed" });
});

/* ---------------- connections / user isolation ---------------- */

test("connection: tokens stored encrypted; status exposes no token material", async () => {
  const db = await connected();
  assert.ok(!/ACCESS-1|REFRESH-1/.test(JSON.stringify(rows(db, "etsy_connections"))));
  assert.deepEqual(await store.getConnectionStatus(db, A), {
    connected: true, status: "active", etsyUserId: "12345", scopes: "shops_r",
    accessExpiresAt: NOW + 3600, connectedAt: NOW, updatedAt: NOW
  });
});

test("isolation: another user sees nothing, cannot refresh or delete it", async () => {
  const db = await connected();
  assert.deepEqual(await store.getConnectionStatus(db, B), { connected: false });
  const f = mockFetch({ body: tokenBody() });
  assert.deepEqual(await refresh(db, f, { userId: B }), { result: "not_connected" });
  assert.deepEqual(await store.deleteConnection(db, B), { removed: false });
  assert.equal(f.calls.length, 0);
  assert.ok(row(db, A));
});

test("isolation: one Etsy account cannot be linked to a second user", async () => {
  const db = await connected();
  await assert.rejects(connect(db, B, tokens(9)), { code: "etsy_account_in_use" });
  assert.equal(rows(db, "etsy_connections").length, 1);
  assert.equal(await readRefresh(db), "12345.REFRESH-1");
});

test("isolation: a ciphertext copied between users cannot be used", async () => {
  const db = await connected();
  await connect(db, B, tokens(5, "999"));
  const a = row(db, A);
  db.raw.prepare("UPDATE etsy_connections SET refresh_token_ciphertext = ?, refresh_token_iv = ? WHERE user_id = ?")
    .run(a.refresh_token_ciphertext, a.refresh_token_iv, B);
  const f = mockFetch({ body: tokenBody() });
  assert.deepEqual(await refresh(db, f, { userId: B }), { result: "reconnect_required", reason: "decrypt_failed" });
  assert.equal(f.calls.length, 0);
});

test("connection: reconnect replaces tokens, clears lock and restores active", async () => {
  const db = await connected();
  db.raw.exec("UPDATE etsy_connections SET status = 'reconnect_required', refresh_lock_id = 'x', refresh_lock_expires_at = 9999999999");
  await connect(db, A, tokens(3), NOW + 5);
  const r = row(db);
  assert.equal(r.status, "active");
  assert.equal(r.token_version, 2);
  assert.equal(r.refresh_lock_id, null);
  assert.equal(await readRefresh(db), "12345.REFRESH-3");
});

test("disconnect: removes only this user's rows and works without any key", async () => {
  const db = await connected();
  await connect(db, B, tokens(5, "999"));
  await store.saveOAuthState(db, ENV, flow);
  await store.saveOAuthState(db, ENV, { ...flow, userId: B, state: "state-B" });
  assert.deepEqual(await store.deleteConnection(db, A), { removed: true });
  assert.deepEqual(rows(db, "etsy_connections").map((r) => r.user_id), [B]);
  assert.deepEqual(rows(db, "etsy_oauth_states").map((r) => r.user_id), [B]);
  assert.deepEqual(await store.deleteConnection(db, A), { removed: false });
});

/* ---------------- refresh ---------------- */

test("refresh: skipped while valid; runs near expiry", async () => {
  const db = await connected();
  const f = mockFetch({ body: tokenBody() });
  assert.equal((await refresh(db, f, { force: false })).result, "still_valid");
  assert.equal(f.calls.length, 0);
  assert.equal((await refresh(db, f, { force: false, now: NOW + 3600 })).result, "refreshed");
});

test("refresh: saves the newest refresh token and uses it next time", async () => {
  const db = await connected();
  const f = mockFetch((n) => ({ body: tokenBody(n + 1) }));
  await refresh(db, f);
  await refresh(db, f);
  assert.deepEqual(f.calls.map((c) => new URLSearchParams(c.init.body).get("refresh_token")), ["12345.REFRESH-1", "12345.REFRESH-2"]);
  assert.equal(await readRefresh(db), "12345.REFRESH-3");
  assert.equal(row(db).token_version, 3);
  assert.equal(row(db).refresh_lock_id, null);
});

test("refresh: keeps stored scopes if the response omits them", async () => {
  const db = await connected();
  await refresh(db, mockFetch({ body: tokenBody(2, "12345", { scope: undefined }) }));
  assert.equal(row(db).scopes, "shops_r");
});

test("refresh: parallel calls reach Etsy once", async () => {
  const db = await connected();
  const f = mockFetch({ body: tokenBody() });
  const results = await Promise.all([refresh(db, f), refresh(db, f), refresh(db, f)]);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(results.map((r) => r.result).sort(), ["busy", "busy", "refreshed"]);
});

test("refresh: an expired lock is taken over, a live one is respected", async () => {
  const db = await connected();
  db.raw.prepare("UPDATE etsy_connections SET refresh_lock_id = 'old', refresh_lock_expires_at = ?").run(NOW + 30);
  const f = mockFetch({ body: tokenBody() });
  assert.equal((await refresh(db, f)).result, "busy");
  assert.equal((await refresh(db, f, { now: NOW + 31 })).result, "refreshed");
});

test("refresh: invalid_grant marks reconnect and stops further calls", async () => {
  const db = await connected();
  const f = mockFetch({ status: 400, body: { error: "invalid_grant" } });
  assert.deepEqual(await refresh(db, f), { result: "reconnect_required", reason: "invalid_grant" });
  assert.equal((await refresh(db, f)).result, "reconnect_required");
  assert.equal(f.calls.length, 1);
  assert.equal(row(db).status, "reconnect_required");
});

test("refresh: temporary failures keep tokens and release the lock", async () => {
  for (const reply of [{ status: 500 }, { status: 429 }, new Error("down"), { status: 401, body: { error: "invalid_client" } }, { body: "junk" }]) {
    const db = await connected();
    const before = row(db).refresh_token_ciphertext;
    assert.equal((await refresh(db, mockFetch(reply))).result, "temporary_failure");
    const r = row(db);
    assert.equal(r.status, "active");
    assert.equal(r.refresh_token_ciphertext, before);
    assert.equal(r.refresh_lock_id, null);
  }
});

test("refresh: bad current key stops before Etsy is called", async () => {
  const db = await connected();
  const f = mockFetch({ body: tokenBody() });
  await assert.rejects(store.refreshConnection(db, { ETSY_TOKEN_KEY_VERSION: "2", ETSY_TOKEN_KEY_V1: KEY1 }, { userId: A, clientId: CLIENT, fetchImpl: f, force: true, now: NOW }), { code: "key_missing" });
  assert.equal(f.calls.length, 0);
  assert.equal(row(db).refresh_lock_id, null);
});

test("refresh: wrong key asks to reconnect but is recoverable", async () => {
  const db = await connected();
  const f = mockFetch({ body: tokenBody() });
  const wrong = { ...ENV, ETSY_TOKEN_KEY_V1: KEY2 };
  const out = await store.refreshConnection(db, wrong, { userId: A, clientId: CLIENT, fetchImpl: f, force: true, now: NOW });
  assert.equal(out.result, "reconnect_required");
  assert.equal(f.calls.length, 0);
  assert.equal(row(db).status, "active");
  assert.equal((await refresh(db, f)).result, "refreshed");
});

test("refresh: re-encrypts with the new key version after rotation", async () => {
  const db = await connected();
  const rotated = { ETSY_TOKEN_KEY_VERSION: "2", ETSY_TOKEN_KEY_V1: KEY1, ETSY_TOKEN_KEY_V2: KEY2 };
  await store.refreshConnection(db, rotated, { userId: A, clientId: CLIENT, fetchImpl: mockFetch({ body: tokenBody() }), force: true, now: NOW });
  assert.equal(row(db).key_version, 2);
  assert.equal(await readRefresh(db, rotated), "12345.REFRESH-2");
});

test("refresh: a different Etsy account in the response is never saved", async () => {
  const db = await connected();
  const before = row(db).refresh_token_ciphertext;
  const out = await refresh(db, mockFetch({ body: tokenBody(2, "999") }));
  assert.deepEqual(out, { result: "reconnect_required", reason: "account_mismatch" });
  assert.equal(row(db).etsy_user_id, "12345");
  assert.equal(row(db).refresh_token_ciphertext, before);
});

test("refresh: disconnect during the request is not undone", async () => {
  const db = await connected();
  const out = await refresh(db, mockFetch(async () => { await store.deleteConnection(db, A); return { body: tokenBody() }; }));
  assert.equal(out.result, "superseded");
  assert.equal(rows(db, "etsy_connections").length, 0);
});

test("refresh: reconnect during the request is not overwritten", async () => {
  for (const reply of [{ body: tokenBody(2) }, { status: 400, body: { error: "invalid_grant" } }]) {
    const db = await connected();
    const out = await refresh(db, mockFetch(async () => {
      await connect(db, A, tokens(7));
      return reply;
    }));
    assert.equal(out.result, "superseded");
    assert.equal(row(db).status, "active");
    assert.equal(await readRefresh(db), "12345.REFRESH-7");
  }
});

const isSave = (sql) => sql.startsWith("UPDATE etsy_connections SET access_token_ciphertext");

test("refresh: a failed save is retried without calling Etsy again", async () => {
  let failures = 2;
  const db = await connected({ failRun: (sql) => { if (isSave(sql) && failures-- > 0) throw new Error("D1 down"); } });
  const f = mockFetch({ body: tokenBody() });
  assert.equal((await refresh(db, f)).result, "refreshed");
  assert.equal(f.calls.length, 1);
  assert.equal(await readRefresh(db), "12345.REFRESH-2");
});

test("refresh: a save that committed but reported an error counts as refreshed", async () => {
  let once = true;
  const db = await connected({ failRun: (sql, raw, p) => {
    if (isSave(sql) && once) { once = false; raw.prepare(sql).run(...p); throw new Error("lost reply"); }
  } });
  assert.equal((await refresh(db, mockFetch({ body: tokenBody() }))).result, "refreshed");
  assert.equal(row(db).token_version, 2);
});

test("refresh: if saving always fails, asks to reconnect", async () => {
  const db = await connected({ failRun: (sql) => { if (isSave(sql)) throw new Error("D1 down"); } });
  assert.deepEqual(await refresh(db, mockFetch({ body: tokenBody() })), { result: "reconnect_required", reason: "save_failed" });
  assert.equal(row(db).status, "reconnect_required");
});

/* ---------------- flow cancellation and race guards ---------------- */

const finish = (db, stateHash, userId = A, t = tokens(1)) =>
  store.saveConnection(db, ENV, { userId, stateHash, tokens: t, now: NOW });

test("flow: cannot save without a consumed state of the same user, or twice", async () => {
  const db = makeDB();
  await store.saveOAuthState(db, ENV, flow);
  const hash = await oauth.sha256Base64Url("state-A");
  await assert.rejects(finish(db, hash), { code: "flow_superseded" });      // not consumed yet
  assert.equal(rows(db, "etsy_oauth_states").length, 0);                    // and is discarded
  const { stateHash } = await beginFlow(db);
  await assert.rejects(finish(db, stateHash, B), { code: "flow_superseded" });
  await finish(db, stateHash);
  await assert.rejects(finish(db, stateHash, A, tokens(2)), { code: "flow_superseded" });
  assert.equal(await readRefresh(db), "12345.REFRESH-1");
});

test("flow: disconnect during the token exchange is not undone", async () => {
  const db = makeDB();
  const { stateHash } = await beginFlow(db);
  await store.deleteConnection(db, A);
  await assert.rejects(finish(db, stateHash), { code: "flow_superseded" });
  assert.equal(rows(db, "etsy_connections").length, 0);
});

test("flow: an older callback cannot override a newer flow", async () => {
  const db = makeDB();
  const older = await beginFlow(db);
  const newer = await beginFlow(db);
  await finish(db, newer.stateHash, A, tokens(2));
  await assert.rejects(finish(db, older.stateHash), { code: "flow_superseded" });
  assert.equal(await readRefresh(db), "12345.REFRESH-2");
});

test("flow: another user starting at the expiry edge does not cancel an exchange", async () => {
  const db = makeDB();
  await store.saveOAuthState(db, ENV, flow);
  const used = await consume(db, { now: NOW + 599 });
  await store.saveOAuthState(db, ENV, { ...flow, userId: B, state: "state-B", now: NOW + 605 });
  await finish(db, used.stateHash);
  assert.ok(row(db));
});

const isLock = (sql) => sql.startsWith("UPDATE etsy_connections SET refresh_lock_id = ?");

test("refresh: a row replaced between read and lock is not refreshed", async () => {
  let swap = false;
  const db = await connected({ failRun: (sql, raw) => {
    if (swap && isLock(sql)) { swap = false; raw.exec("UPDATE etsy_connections SET etsy_user_id = '999', refresh_token_ciphertext = 'replacement'"); }
  } });
  swap = true;
  const f = mockFetch({ body: tokenBody() });
  assert.equal((await refresh(db, f)).result, "busy");
  assert.equal(f.calls.length, 0);
});

test("refresh: a changed version between read and lock blocks the lock", async () => {
  let bump = false;
  const db = await connected({ failRun: (sql, raw) => {
    if (bump && isLock(sql)) { bump = false; raw.exec("UPDATE etsy_connections SET token_version = 9"); }
  } });
  bump = true;
  assert.equal((await refresh(db, mockFetch({ body: tokenBody() }))).result, "busy");
});

test("refresh: save and release need BOTH the lock id and the version", async () => {
  const changes = ["refresh_lock_id = 'other'", "token_version = 9"];
  for (const change of changes) {
    for (const reply of [{ body: tokenBody() }, { status: 500 }, { status: 400, body: { error: "invalid_grant" } }]) {
      const db = await connected();
      const before = row(db).refresh_token_ciphertext;
      let lockAfter;
      const out = await refresh(db, mockFetch(async () => {
        db.raw.exec("UPDATE etsy_connections SET " + change);
        lockAfter = row(db).refresh_lock_id;
        return reply;
      }));
      assert.equal(out.result, reply.status === 500 ? "temporary_failure" : "superseded");
      assert.equal(row(db).refresh_token_ciphertext, before);
      assert.equal(row(db).refresh_lock_id, lockAfter);
      assert.equal(row(db).status, "active");
    }
  }
});

test("refresh: committed save followed by failing retries still reports refreshed", async () => {
  let n = 0;
  const db = await connected({ failRun: (sql, raw, p) => {
    if (!isSave(sql)) return;
    if (++n === 1) raw.prepare(sql).run(...p);
    throw new Error("D1 down");
  } });
  assert.equal((await refresh(db, mockFetch({ body: tokenBody() }))).result, "refreshed");
  assert.equal(row(db).status, "active");
});

test("refresh: disconnect while saves are failing reports superseded", async () => {
  const db = await connected({ failRun: (sql, raw) => {
    if (isSave(sql)) { raw.exec("DELETE FROM etsy_connections"); throw new Error("D1 down"); }
  } });
  assert.equal((await refresh(db, mockFetch({ body: tokenBody() }))).result, "superseded");
});

test("refresh: if the database stays unreachable the outcome is unconfirmed", async () => {
  let down = false;
  const db = await connected({ failRun: (sql) => { if (isSave(sql)) down = true; if (down) throw new Error("D1 down"); } });
  assert.deepEqual(await refresh(db, mockFetch({ body: tokenBody() })), { result: "temporary_failure", reason: "save_unconfirmed" });
});

/* ---------------- Supabase verification (mocked) ---------------- */

const CFG = { supabaseUrl: "https://example.supabase.test", publishableKey: "dummy-publishable" };
const req = (auth) => new Request("https://app.test/x", { headers: auth ? { Authorization: auth } : {} });

test("auth: returns only the id Supabase reports", async () => {
  const f = mockFetch({ body: { id: A, email: "a@example.org" } });
  assert.deepEqual(await getVerifiedSupabaseUser(req("Bearer tok"), { ...CFG, fetchImpl: f }), { id: A });
  assert.equal(f.calls[0].url, "https://example.supabase.test/auth/v1/user");
  assert.equal(f.calls[0].init.headers.Authorization, "Bearer tok");
  assert.equal(f.calls[0].init.redirect, "manual");
  assert.ok(f.calls[0].init.signal instanceof AbortSignal);
});

test("auth: fails closed", async () => {
  const ok = mockFetch({ body: { id: A } });
  for (const header of [null, "tok", "Basic x", "Bearer "]) {
    assert.equal(await getVerifiedSupabaseUser(req(header), { ...CFG, fetchImpl: ok }), null);
  }
  assert.equal(await getVerifiedSupabaseUser(req("Bearer t"), { fetchImpl: ok }), null);
  assert.equal(await getVerifiedSupabaseUser(req("Bearer t"), { ...CFG, supabaseUrl: "http://x.test", fetchImpl: ok }), null);
  assert.equal(ok.calls.length, 0);
  for (const reply of [{ status: 401 }, { body: {} }, { body: { id: 5 } }, { body: "junk" }, new Error("down")]) {
    assert.equal(await getVerifiedSupabaseUser(req("Bearer t"), { ...CFG, fetchImpl: mockFetch(reply) }), null);
  }
});

/* ---------------- global guarantees ---------------- */

test("source: no routes, no hardcoded credentials, only Etsy tables in SQL", () => {
  for (const name of ["supabase-auth", "etsy-crypto", "etsy-oauth", "etsy-store"]) {
    const src = fs.readFileSync(path.join(HERE, "../functions/_shared/" + name + ".js"), "utf8");
    assert.doesNotMatch(src, /export\s+(async\s+)?(function|const)\s+onRequest/, name);
    assert.doesNotMatch(src, /sb_publishable_|sb_secret_|eyJ[A-Za-z0-9_-]{20}|[0-9a-f]{40,}|supabase\.co/, name);
    assert.doesNotMatch(src, /\b(free_users|creator_pro|creator_invites|licenses|generations|generation_requests)\b/, name);
    assert.doesNotMatch(src, /openapi\.etsy|\/v3\/application|x-api-key|SHARED_SECRET/i, name);
  }
});

after(() => {
  assert.equal(realNetworkCalls, 0, "a real network call was attempted");
  assert.ok(!logs.some((l) => /ACCESS-|REFRESH-|VERIFIER|dummy-keystring/.test(l)), "a secret reached the logs");
});
