// Phase 1B tests for the /api/etsy/* routes and owner test pages.
// MOCKED: Supabase, Etsy's token endpoint and D1 (node:sqlite shim). Any other network call fails.
// All keys, tokens and user ids below are dummy values.
// Run: node --no-warnings --test tests/etsy-routes.test.mjs   (from the project root)
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { DatabaseSync } from "node:sqlite";

import * as connectRoute from "../functions/api/etsy/connect.js";
import * as callbackRoute from "../functions/api/etsy/callback.js";
import * as statusRoute from "../functions/api/etsy/status.js";
import * as disconnectRoute from "../functions/api/etsy/disconnect.js";
import { sha256Base64Url } from "../functions/_shared/etsy-oauth.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(HERE, "..", p), "utf8");
const MIGRATION = read("migrations/0001_etsy_oauth.sql");

const ORIGIN = "https://tag-pulse-ai.pages.dev";
const A = "user-aaaa", B = "user-bbbb", STRANGER = "user-cccc";
const SESSIONS = { "session-a": A, "session-b": B, "session-c": STRANGER };

const logs = [];
for (const k of ["log", "warn", "error"]) console[k] = (...a) => { logs.push(a.map((v) => inspect(v, { depth: 8 })).join(" ")); };
const bodies = []; // every response body and Location header, checked for leaks at the end

let etsyCalls, etsyReply, unexpected = [], issued;
const tick = () => new Promise((r) => setImmediate(r));
const tokenReply = (id = "12345") => {
  const n = ++issued;
  return { status: 200, body: { access_token: `${id}.ACCESS-${n}`, refresh_token: `${id}.REFRESH-${n}`, token_type: "Bearer", expires_in: 3600, scope: "shops_r" } };
};
globalThis.fetch = async (url, init) => {
  await tick();
  if (String(url) === "https://sjhjoapislwdhtqpbotz.supabase.co/auth/v1/user") {
    const id = SESSIONS[String(init.headers.Authorization).slice(7)];
    return new Response(JSON.stringify(id ? { id } : {}), { status: id ? 200 : 401 });
  }
  if (String(url) === "https://api.etsy.com/v3/public/oauth/token") {
    etsyCalls.push(Object.fromEntries(new URLSearchParams(init.body)));
    const r = await etsyReply(etsyCalls.length);
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body || {}), { status: r.status });
  }
  unexpected.push(String(url));
  throw new Error("unexpected network call");
};
beforeEach(() => { etsyCalls = []; issued = 0; etsyReply = () => tokenReply(); });

function makeEnv(extra = {}) {
  const raw = new DatabaseSync(":memory:");
  raw.exec(MIGRATION);
  const exec = (sql, p) => ({ success: true, meta: { changes: Number(raw.prepare(sql).run(...p).changes) } });
  const stmt = (sql, p = []) => ({
    bind: (...a) => stmt(sql, a),
    async run() { await tick(); return exec(sql, p); },
    async first() { await tick(); const r = raw.prepare(sql).get(...p); return r === undefined ? null : { ...r }; },
    _exec: () => exec(sql, p)
  });
  const DB = {
    raw, prepare: (s) => stmt(s),
    async batch(list) {
      await tick(); raw.exec("BEGIN");
      try { const out = list.map((s) => s._exec()); raw.exec("COMMIT"); return out; }
      catch (e) { raw.exec("ROLLBACK"); throw e; }
    }
  };
  return { DB, ETSY_KEYSTRING: "dummy-keystring", ETSY_TOKEN_KEY_VERSION: "1", ETSY_TOKEN_KEY_V1: "ab".repeat(32), ETSY_ALLOWED_USER_IDS: `${A}, ${B}`, ...extra };
}
const count = (env, table) => env.DB.raw.prepare("SELECT COUNT(*) n FROM " + table).get().n;
const conn = (env, user) => env.DB.raw.prepare("SELECT * FROM etsy_connections WHERE user_id = ?").get(user);

async function record(response) {
  const text = await response.clone().text();
  bodies.push(text + " " + (response.headers.get("Location") || ""));
  return response;
}
async function post(route, env, { session = "session-a", origin = ORIGIN, headers = {}, body, host = ORIGIN } = {}) {
  const h = { ...headers };
  if (session) h.Authorization = "Bearer " + session;
  if (origin) h.Origin = origin;
  const response = await record(await route.onRequestPost({ env, request: new Request(host + "/api/etsy/x", { method: "POST", headers: h, body }) }));
  return { response, status: response.status, data: await response.json() };
}
/** Etsy's redirect (GET) followed by the page's authenticated completion (POST). */
async function callback(env, { state, cookie, query, host = ORIGIN, session = "session-a", waitUntil }) {
  const q = query ?? `?state=${state}&code=AUTH-CODE`;
  const headers = cookie ? { Cookie: cookie } : {};
  const got = await callbackRoute.onRequestGet({ env, request: new Request(host + "/api/etsy/callback" + q, { headers }) });
  assert.equal(got.status, 302);
  assert.equal(got.headers.get("Set-Cookie"), null);
  const location = got.headers.get("Location");
  if (!location.includes("#")) {
    assert.match(location, /^\/etsy-connect\/\?etsy=[a-z_]+$/);
    return { result: location.split("=")[1], response: got, cleared: false };
  }
  assert.ok(location.startsWith("/etsy-connect/#state="));
  const body = JSON.stringify(Object.fromEntries(new URLSearchParams(location.split("#")[1])));
  const response = await record(await callbackRoute.onRequestPost({ env, waitUntil, request: new Request(host + "/api/etsy/callback", { method: "POST", headers: { ...headers, Origin: ORIGIN, Authorization: "Bearer " + session }, body }) }));
  const data = await response.json();
  return { result: data.result ?? data.error, response, get: got, cleared: /Max-Age=0/.test(response.headers.get("Set-Cookie") || "") };
}
async function start(env, session = "session-a") {
  const r = await post(connectRoute, env, { session });
  assert.equal(r.status, 200);
  const url = new URL(r.data.authorization_url);
  return { session, url, state: url.searchParams.get("state"), cookie: r.response.headers.get("Set-Cookie").split(";")[0] };
}
async function connectUser(env, session = "session-a") {
  const flow = await start(env, session);
  assert.equal((await callback(env, flow)).result, "connected");
  return flow;
}
const status = (env, session = "session-a", body) => post(statusRoute, env, { session, body: body && JSON.stringify(body) });

/* ---------------- authentication and gating ---------------- */

const ROUTES = [["connect", connectRoute], ["status", statusRoute], ["disconnect", disconnectRoute], ["callback", callbackRoute]];

test("auth: every POST route rejects missing or invalid sessions", async () => {
  const env = makeEnv();
  for (const [name, route] of ROUTES) {
    for (const session of [null, "forged"]) assert.equal((await post(route, env, { session })).status, 401, name);
  }
  assert.equal(count(env, "etsy_oauth_states"), 0);
});

test("auth: foreign Origin and non-production hosts are refused", async () => {
  const env = makeEnv();
  for (const [name, route] of ROUTES) {
    assert.equal((await post(route, env, { origin: "https://evil.example" })).status, 403, name);
    assert.equal((await post(route, env, { host: "https://abc.tag-pulse-ai.pages.dev" })).status, 400, name);
  }
});

test("allowlist: only listed users can connect or read status; empty list allows nobody", async () => {
  for (const [env, session] of [[makeEnv(), "session-c"], [makeEnv({ ETSY_ALLOWED_USER_IDS: "" }), "session-a"], [makeEnv({ ETSY_ALLOWED_USER_IDS: undefined }), "session-a"]]) {
    for (const route of [connectRoute, statusRoute, callbackRoute]) assert.equal((await post(route, env, { session })).status, 403);
    assert.equal(count(env, "etsy_oauth_states"), 0);
  }
});

test("config: connect fails closed and never echoes values", async () => {
  const cases = [
    [{ ETSY_KEYSTRING: "" }, "keystring_missing"],
    [{ ETSY_TOKEN_KEY_V1: undefined }, "encryption_key_missing"],
    [{ ETSY_TOKEN_KEY_VERSION: undefined }, "encryption_key_missing"],
    [{ ETSY_TOKEN_KEY_V1: "SHORT-BAD-KEY" }, "encryption_key_invalid"]
  ];
  for (const [extra, reason] of cases) {
    const env = makeEnv(extra);
    const r = await post(connectRoute, env);
    assert.deepEqual([r.status, r.data], [503, { error: "etsy_not_configured", reason }]);
    assert.equal((await status(env)).data.configured, false);
    assert.equal((await status(env, "session-a", { action: "refresh" })).status, 503);
    assert.equal(count(env, "etsy_oauth_states"), 0);
  }
  assert.equal((await post(connectRoute, makeEnv({ DB: undefined }))).status, 503);
});

/* ---------------- connect ---------------- */

test("connect: documented URL, shops_r only, hardened cookie, nothing secret returned", async () => {
  const env = makeEnv();
  const r = await post(connectRoute, env);
  assert.deepEqual(Object.keys(r.data), ["authorization_url"]);
  const url = new URL(r.data.authorization_url);
  assert.equal(url.origin + url.pathname, "https://www.etsy.com/oauth/connect");
  assert.equal(url.searchParams.get("scope"), "shops_r");
  assert.equal(url.searchParams.get("redirect_uri"), ORIGIN + "/api/etsy/callback");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  const cookie = r.response.headers.get("Set-Cookie");
  assert.match(cookie, /^__Host-tp_etsy_oauth=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
  assert.ok(!r.data.authorization_url.includes(cookie.split(/[=;]/)[1]));
  assert.equal(r.response.headers.get("Cache-Control"), "no-store");
  assert.equal(etsyCalls.length, 0);
});

/* ---------------- callback ---------------- */

test("success: PKCE verifier matches the challenge, tokens encrypted, status safe", async () => {
  const env = makeEnv();
  const flow = await start(env);
  const done = await callback(env, flow);
  assert.equal(done.result, "connected");
  assert.ok(done.cleared);
  assert.equal(done.get.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(done.get.headers.get("Cache-Control"), "no-store");
  assert.equal(etsyCalls.length, 1);
  assert.equal(etsyCalls[0].code, "AUTH-CODE");
  assert.equal(await sha256Base64Url(etsyCalls[0].code_verifier), flow.url.searchParams.get("code_challenge"));
  assert.ok(!/ACCESS-|REFRESH-/.test(JSON.stringify(conn(env, A))));
  assert.equal(count(env, "etsy_oauth_states"), 0);
  const s = (await status(env)).data;
  assert.deepEqual(Object.keys(s.connection).sort(), ["accessExpiresAt", "connected", "connectedAt", "etsyUserId", "scopes", "status", "updatedAt"]);
  assert.equal(s.connection.etsyUserId, "12345");
});

test("replay: the same callback works once", async () => {
  const env = makeEnv();
  const flow = await connectUser(env);
  assert.equal((await callback(env, flow)).result, "expired");
  assert.equal(etsyCalls.length, 1);
});

test("replay: two simultaneous callbacks exchange the code once", async () => {
  const env = makeEnv();
  const flow = await start(env);
  const results = await Promise.all([callback(env, flow), callback(env, flow)]);
  assert.deepEqual(results.map((r) => r.result).sort(), ["connected", "expired"]);
  assert.equal(etsyCalls.length, 1);
});

test("expiry: an old state is rejected before Etsy is called", async () => {
  const env = makeEnv();
  const flow = await start(env);
  env.DB.raw.exec("UPDATE etsy_oauth_states SET expires_at = unixepoch() - 1");
  assert.equal((await callback(env, flow)).result, "expired");
  assert.equal(etsyCalls.length, 0);
});

test("binding: missing, wrong or duplicated cookie fails and leaves the real flow usable", async () => {
  const env = makeEnv();
  const flow = await start(env);
  for (const cookie of [undefined, "__Host-tp_etsy_oauth=" + "x".repeat(43), `${flow.cookie}; ${flow.cookie}`, flow.cookie.replace("__Host-", "")]) {
    const r = await callback(env, { state: flow.state, cookie });
    assert.equal(r.result, "expired");
    assert.equal(r.cleared, false);
  }
  assert.equal(etsyCalls.length, 0);
  assert.equal((await callback(env, flow)).result, "connected");
});

test("cross-user: A's state with B's cookie (and the reverse) connects nobody", async () => {
  const env = makeEnv();
  const a = await start(env, "session-a"), b = await start(env, "session-b");
  assert.equal((await callback(env, { state: a.state, cookie: b.cookie })).result, "expired");
  assert.equal((await callback(env, { state: b.state, cookie: a.cookie })).result, "expired");
  assert.equal(count(env, "etsy_connections"), 0);
  await callback(env, a);
  assert.deepEqual(env.DB.raw.prepare("SELECT user_id FROM etsy_connections").all().map((r) => r.user_id), [A]);
});

test("invalid queries and wrong host never reach Etsy or touch the cookie", async () => {
  const env = makeEnv();
  const flow = await start(env);
  for (const query of ["", "?code=x", "?state=bad&code=x", `?state=${flow.state}&state=${flow.state}&code=x`]) {
    const r = await callback(env, { cookie: flow.cookie, query });
    assert.deepEqual([r.result, r.cleared], ["failed", false]);
  }
  assert.equal((await callback(env, { ...flow, host: "https://abc.tag-pulse-ai.pages.dev" })).result, "failed");
  assert.equal(etsyCalls.length, 0);
});

test("denied or other Etsy error: nothing stored, no echo, state consumed", async () => {
  for (const [error, expected] of [["access_denied", "denied"], ["server_error", "failed"]]) {
    const env = makeEnv();
    const flow = await start(env);
    const r = await callback(env, { cookie: flow.cookie, query: `?state=${flow.state}&error=${error}&error_description=ECHO-ME` });
    assert.deepEqual([r.result, r.cleared], [expected, false]);
    assert.equal((await callback(env, flow)).result, "expired");
    assert.equal(etsyCalls.length, 0);
    assert.equal(count(env, "etsy_connections"), 0);
  }
});

test("token exchange failures are generic and store nothing", async () => {
  for (const reply of [{ status: 400, body: { error: "invalid_grant", error_description: "ECHO-ME" } }, { status: 500 }, new Error("ECHO-ME"), { status: 200, body: {} }]) {
    const env = makeEnv();
    etsyReply = () => reply;
    assert.equal((await callback(env, await start(env))).result, "failed");
    assert.equal(count(env, "etsy_connections"), 0);
  }
});

test("allowlist removed during the flow: no exchange", async () => {
  const env = makeEnv();
  const flow = await start(env);
  env.ETSY_ALLOWED_USER_IDS = B;
  assert.equal((await callback(env, flow)).result, "etsy_not_enabled_for_account");
  assert.equal(etsyCalls.length, 0);
});

test("callback without configuration keeps the flow unused", async () => {
  const env = makeEnv();
  const flow = await start(env);
  const key = env.ETSY_TOKEN_KEY_V1;
  delete env.ETSY_TOKEN_KEY_V1;
  assert.equal((await callback(env, flow)).result, "etsy_not_configured");
  env.ETSY_TOKEN_KEY_V1 = key;
  assert.equal((await callback(env, flow)).result, "connected");
});

test("one Etsy account cannot be taken by a second user", async () => {
  const env = makeEnv();
  await connectUser(env, "session-a");
  assert.equal((await callback(env, await start(env, "session-b"))).result, "account_in_use");
  assert.equal(count(env, "etsy_connections"), 1);
  assert.ok(conn(env, A));
});

test("disconnect during the token exchange wins", async () => {
  const env = makeEnv();
  const flow = await start(env);
  etsyReply = async () => { await post(disconnectRoute, env); return tokenReply(); };
  assert.equal((await callback(env, flow)).result, "cancelled");
  assert.equal(count(env, "etsy_connections"), 0);
});

/* ---------------- completion is tied to the signed-in user ---------------- */

test("GET callback alone consumes, exchanges and stores nothing", async () => {
  const env = makeEnv();
  const flow = await start(env);
  const got = await callbackRoute.onRequestGet({ env, request: new Request(`${ORIGIN}/api/etsy/callback?state=${flow.state}&code=C`, { headers: { Cookie: flow.cookie } }) });
  assert.equal(got.headers.get("Location"), `/etsy-connect/#state=${flow.state}&code=C`);
  assert.equal(env.DB.raw.prepare("SELECT consumed_at c FROM etsy_oauth_states").get().c, null);
  assert.equal(etsyCalls.length, 0);
});

test("shared browser: signed out or another user cannot complete someone's flow", async () => {
  const env = makeEnv();
  const flow = await start(env, "session-a");
  assert.equal((await callback(env, { ...flow, session: "signed-out" })).result, "unauthorized");
  assert.equal((await callback(env, { ...flow, session: "session-b" })).result, "wrong_account");
  assert.equal((await callback(env, flow)).result, "expired"); // burned
  assert.equal(etsyCalls.length, 0);
  assert.equal(count(env, "etsy_connections"), 0);
});

test("a superseded or failed older flow leaves the newer flow's cookie alone", async () => {
  const env = makeEnv();
  const first = await start(env);
  let second;
  etsyReply = async (n) => { if (n === 1) second = await start(env); return tokenReply(); };
  const old = await callback(env, first);
  assert.deepEqual([old.result, old.cleared], ["cancelled", false]);
  assert.equal((await callback(env, second)).result, "connected");
});

test("completion and refresh are registered with waitUntil", async () => {
  const env = makeEnv();
  const waits = [];
  const waitUntil = (p) => waits.push(p);
  const flow = await start(env);
  assert.equal((await callback(env, { ...flow, waitUntil })).result, "connected");
  await statusRoute.onRequestPost({ env, waitUntil, request: new Request(ORIGIN + "/api/etsy/status", { method: "POST", headers: { Authorization: "Bearer session-a" }, body: '{"action":"refresh"}' }) });
  assert.equal(waits.length, 2);
  await Promise.all(waits);
});

/* ---------------- status, refresh, disconnect ---------------- */

test("isolation: users see and change only their own connection", async () => {
  const env = makeEnv();
  await connectUser(env, "session-a");
  const injected = JSON.stringify({ user_id: A, userId: A });
  const b = await post(statusRoute, env, { session: "session-b", body: injected });
  assert.deepEqual(b.data.connection, { connected: false });
  assert.deepEqual((await status(env, "session-b", { action: "refresh" })).data.refresh, { result: "not_connected" });
  assert.deepEqual((await post(disconnectRoute, env, { session: "session-b", body: injected })).data, { disconnected: true, removed: false });
  assert.ok(conn(env, A));
  assert.equal(etsyCalls.length, 1);
});

test("status: a plain check never refreshes, even when expired", async () => {
  const env = makeEnv();
  await connectUser(env);
  env.DB.raw.exec("UPDATE etsy_connections SET access_expires_at = 1");
  for (const body of [undefined, "not json", "null", '{"action":"other"}']) await post(statusRoute, env, { body });
  assert.equal(etsyCalls.length, 1);
});

test("refresh: rotates to the newest token each time", async () => {
  const env = makeEnv();
  await connectUser(env);
  for (let i = 0; i < 2; i++) assert.deepEqual((await status(env, "session-a", { action: "refresh" })).data.refresh, { result: "refreshed" });
  assert.deepEqual(etsyCalls.slice(1).map((c) => [c.grant_type, c.refresh_token]), [["refresh_token", "12345.REFRESH-1"], ["refresh_token", "12345.REFRESH-2"]]);
  assert.equal(conn(env, A).token_version, 3);
});

test("refresh: simultaneous requests reach Etsy once", async () => {
  const env = makeEnv();
  await connectUser(env);
  const out = await Promise.all([1, 2, 3].map(() => status(env, "session-a", { action: "refresh" })));
  assert.deepEqual(out.map((r) => r.data.refresh.result).sort(), ["busy", "busy", "refreshed"]);
  assert.equal(etsyCalls.length, 2);
});

test("refresh: revoked grant asks to reconnect, outage keeps the connection", async () => {
  const env = makeEnv();
  await connectUser(env);
  etsyReply = () => ({ status: 503 });
  let r = (await status(env, "session-a", { action: "refresh" })).data;
  assert.deepEqual([r.refresh.result, r.connection.status], ["temporary_failure", "active"]);
  etsyReply = () => ({ status: 400, body: { error: "invalid_grant" } });
  r = (await status(env, "session-a", { action: "refresh" })).data;
  assert.deepEqual([r.refresh.result, r.connection.status], ["reconnect_required", "reconnect_required"]);
  etsyReply = () => tokenReply();
  await connectUser(env);
  assert.equal((await status(env)).data.connection.status, "active");
});

test("disconnect: works without config or allowlist, removes only own data, clears cookie", async () => {
  const env = makeEnv();
  await connectUser(env, "session-a");
  etsyReply = () => tokenReply("999");
  await connectUser(env, "session-b");
  const pending = await start(env, "session-a");
  Object.assign(env, { ETSY_KEYSTRING: undefined, ETSY_TOKEN_KEY_V1: undefined, ETSY_ALLOWED_USER_IDS: "" });
  const r = await post(disconnectRoute, env);
  assert.deepEqual(r.data, { disconnected: true, removed: true });
  assert.match(r.response.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.equal(conn(env, A), undefined);
  assert.ok(conn(env, B));
  assert.equal(count(env, "etsy_oauth_states"), 0);
  assert.ok(pending);
});

test("database errors give generic responses", async () => {
  const env = makeEnv();
  env.DB.raw.exec("DROP TABLE etsy_connections; DROP TABLE etsy_oauth_states");
  for (const [name, route] of ROUTES) {
    if (name === "callback") continue;
    const r = await post(route, env);
    assert.deepEqual([r.status, r.data], [500, { error: `etsy_${name}_failed` }]);
  }
  const cb = await callback(env, { state: "s".repeat(43), cookie: "__Host-tp_etsy_oauth=" + "c".repeat(43) });
  assert.deepEqual([cb.result, cb.cleared], ["failed", false]); // flow not used, cookie kept
});

/* ---------------- route surface and pages ---------------- */

test("routes expose only the intended method", () => {
  for (const [name, route] of ROUTES) assert.deepEqual(Object.keys(route), name === "callback" ? ["onRequestGet", "onRequestPost"] : ["onRequestPost"]);
});

test("source: no Etsy data endpoint, shared secret or AI call", () => {
  const files = ["functions/_shared/etsy-http.js", ...["connect", "callback", "status", "disconnect"].map((n) => `functions/api/etsy/${n}.js`)];
  for (const file of files) assert.doesNotMatch(read(file), /openapi\.etsy|\/v3\/application|x-api-key|SHARED_SECRET|groq/i, file);
});

test("owner page: valid script, required notice, safe rendering", () => {
  const html = read("public/etsy-connect/index.html");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 2);
  for (const s of scripts) new vm.Script(s[1]);
  assert.ok(html.indexOf(scripts[0][0]) < html.indexOf("<script src="), "fragment is cleared before external scripts");
  assert.ok(html.includes("The term 'Etsy' is a trademark of Etsy, Inc. This Application uses Etsy's API, but is not endorsed or certified by Etsy."));
  assert.match(html, /noindex/);
  assert.doesNotMatch(html, /innerHTML|document\.write|eval\(|refresh_token/);
});

test("keygen page: no external resources or network; produces a valid 64-hex key", () => {
  const html = read("public/etsy-connect/keygen.html");
  assert.match(html, /default-src 'none'/);
  assert.doesNotMatch(html, /src=|href=|fetch\(|XMLHttpRequest|sendBeacon|localStorage/);
  const out = { value: "", select() {} };
  let click;
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    crypto, Uint8Array, Array,
    document: { getElementById: (id) => (id === "out" ? out : { addEventListener: (_, f) => { click = f; } }) }
  });
  click();
  assert.match(out.value, /^[0-9a-f]{64}$/);
});

after(() => {
  assert.deepEqual(unexpected, [], "unexpected network calls");
  const secret = /ACCESS-\d|REFRESH-\d|AUTH-CODE|ECHO-ME|SHORT-BAD-KEY|abababab|session-[abc]/;
  assert.ok(!logs.some((l) => secret.test(l)), "a secret reached the logs");
  assert.ok(!bodies.some((b) => secret.test(b)), "a secret reached a response");
});
