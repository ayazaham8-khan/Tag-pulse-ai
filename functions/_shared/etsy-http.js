/**
 * TagPulse AI — shared HTTP helpers for the /api/etsy/* routes.
 *
 * Cloudflare configuration read by these routes:
 *   DB                       existing D1 binding
 *   ETSY_KEYSTRING           Etsy app keystring
 *   ETSY_TOKEN_KEY_VERSION   e.g. 1
 *   ETSY_TOKEN_KEY_V<n>      secret, 64 hex characters
 *   ETSY_ALLOWED_USER_IDS    comma-separated Supabase user ids (owner test)
 *
 * The Etsy shared secret is not used in this phase.
 *
 * Only exports helpers, so Cloudflare Pages creates no route for it.
 */

import { assertEncryptionReady } from "./etsy-crypto.js";
import { ETSY_REDIRECT_URI, STATE_TTL_SECONDS } from "./etsy-oauth.js";
import { getVerifiedSupabaseUser } from "./supabase-auth.js";

// The same PUBLIC values already in public/index.html and the existing API
// routes. A publishable key is designed to be visible; it is not a secret.
const SUPABASE_URL = "https://sjhjoapislwdhtqpbotz.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_GwuI7pu4wcqiJUIZlG6lmg_WKpE-16M";

// "__Host-" makes the browser require Secure, Path=/ and no Domain.
export const COOKIE_NAME = "__Host-tp_etsy_oauth";

const APP_ORIGIN = new URL(ETSY_REDIRECT_URI).origin;

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff"
};

export function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...NO_STORE_HEADERS,
      ...extraHeaders
    }
  });
}

export function redirect(location, extraHeaders = {}) {
  return new Response(null, {
    status: 302,
    headers: { Location: location, ...NO_STORE_HEADERS, ...extraHeaders }
  });
}

// Lax: the cookie must come back on Etsy's top-level redirect to the callback.
export function bindingCookie(value) {
  return `${COOKIE_NAME}=${value}; Path=/; Max-Age=${STATE_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearedCookie() {
  return `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

export function readBindingCookie(request) {
  const header = request.headers.get("Cookie") || "";
  const values = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(COOKIE_NAME + "="))
    .map((part) => part.slice(COOKIE_NAME.length + 1));

  return values.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(values[0]) ? values[0] : null;
}

/** The flow works only on the host that matches the registered callback URL. */
export function isAppOrigin(request) {
  return new URL(request.url).origin === APP_ORIGIN;
}

/** Fails closed: an empty or missing list allows nobody. */
export function isAllowedUser(env, userId) {
  return String(env.ETSY_ALLOWED_USER_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .includes(userId);
}

/** Returns null when ready, otherwise a code that never contains a value. */
export async function configProblem(env) {
  if (!String(env.ETSY_KEYSTRING || "").trim()) return "keystring_missing";
  try {
    await assertEncryptionReady(env);
  } catch (err) {
    return err.code === "key_missing" ? "encryption_key_missing" : "encryption_key_invalid";
  }
  return null;
}

export const keystring = (env) => String(env.ETSY_KEYSTRING).trim();

/**
 * Common checks for the POST routes. Returns { userId } or { response }.
 * requireAllowed=false is used by disconnect, so a user can always remove
 * their own stored tokens.
 */
export async function authorizePost(context, { requireAllowed = true } = {}) {
  const { request, env } = context;

  if (!isAppOrigin(request)) {
    return { response: json({ error: "wrong_origin" }, 400) };
  }

  const origin = request.headers.get("Origin");
  if (origin && origin !== APP_ORIGIN) {
    return { response: json({ error: "forbidden_origin" }, 403) };
  }

  const user = await getVerifiedSupabaseUser(request, {
    supabaseUrl: SUPABASE_URL,
    publishableKey: SUPABASE_PUBLISHABLE_KEY
  });
  if (!user) return { response: json({ error: "unauthorized" }, 401) };

  if (requireAllowed && !isAllowedUser(env, user.id)) {
    return { response: json({ error: "etsy_not_enabled_for_account" }, 403) };
  }

  if (!env.DB) return { response: json({ error: "database_unavailable" }, 503) };

  return { userId: user.id };
}

/** Logs a fixed label and a short code only: never URLs, tokens or bodies. */
export function logProblem(where, err) {
  const code = err && typeof err.code === "string" ? err.code : "unexpected";
  console.warn("Etsy " + where + " failed: " + code);
}
