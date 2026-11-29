/**
 * TagPulse AI — Etsy OAuth 2.0 (authorization code + PKCE) helpers.
 *
 * Reference: https://developers.etsy.com/documentation/essentials/authentication/
 *
 * This module talks to Etsy's TOKEN endpoint only. It makes no shop, listing
 * or other API data request, and uses no shared secret.
 *
 * Only exports helpers, so Cloudflare Pages creates no route for it.
 */

import { bytesToBase64Url } from "./etsy-crypto.js";

export const ETSY_AUTHORIZE_URL = "https://www.etsy.com/oauth/connect";
export const ETSY_TOKEN_URL = "https://api.etsy.com/v3/public/oauth/token";

// Must match the callback URL registered in the Etsy developer portal exactly.
export const ETSY_REDIRECT_URI = "https://tag-pulse-ai.pages.dev/api/etsy/callback";

// Connection-only phase: a single read scope. Changing this requires approval,
// and every connected seller would have to authorize again.
export const ETSY_SCOPES = "shops_r";

export const STATE_TTL_SECONDS = 600;

const TOKEN_TIMEOUT_MS = 10000;

const KNOWN_OAUTH_ERRORS = new Set([
  "invalid_request", "invalid_client", "invalid_grant", "unauthorized_client",
  "unsupported_grant_type", "unsupported_response_type", "invalid_scope",
  "access_denied", "server_error", "temporarily_unavailable"
]);

/**
 * code: "invalid_input" | "invalid_grant" | "rejected" | "rate_limited" |
 *       "upstream_error" | "network_error" | "timeout" | "invalid_response"
 */
export class EtsyOAuthError extends Error {
  constructor(code, status = null) {
    super("Etsy OAuth error: " + code); // never includes codes, tokens or bodies
    this.name = "EtsyOAuthError";
    this.code = code;
    this.status = status;
  }
}

/** 32 secure random bytes → 43 base64url characters. */
export function randomUrlToken() {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function sha256Base64Url(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return bytesToBase64Url(new Uint8Array(digest));
}

export async function createPkcePair() {
  const codeVerifier = randomUrlToken();
  const codeChallenge = await sha256Base64Url(codeVerifier);
  return { codeVerifier, codeChallenge };
}

export function buildAuthorizationUrl({ clientId, state, codeChallenge }) {
  if (!clientId || !state || !codeChallenge) {
    throw new EtsyOAuthError("invalid_input");
  }

  const url = new URL(ETSY_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", ETSY_REDIRECT_URI);
  url.searchParams.set("scope", ETSY_SCOPES);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

/**
 * Validates the query string Etsy sends to the callback URL.
 *   { ok: true,  state, code }
 *   { ok: false, reason: "denied" | "invalid", state }
 * Error descriptions sent in the URL are deliberately ignored, so they can
 * never be echoed into a page or a log.
 */
export function parseCallbackParams(requestUrl) {
  const params = new URL(requestUrl).searchParams;
  const invalid = { ok: false, reason: "invalid", state: null };

  for (const name of ["state", "code", "error"]) {
    if (params.getAll(name).length > 1) return invalid;
  }

  const state = params.get("state");
  if (!state || !/^[A-Za-z0-9_-]{43}$/.test(state)) return invalid;

  if (params.has("error")) {
    const reason = params.get("error") === "access_denied" ? "denied" : "invalid";
    return { ok: false, reason, state };
  }

  const code = params.get("code");
  if (!code || code.length > 2048 || /\s/.test(code)) return invalid;

  return { ok: true, state, code };
}

/** Etsy access tokens start with the numeric user id followed by a period. */
export function parseEtsyUserId(accessToken) {
  const match = /^([1-9][0-9]{0,19})\.[^\s]+$/.exec(String(accessToken || ""));
  return match ? match[1] : null;
}

function readTokenResponse(data) {
  const etsyUserId = data && parseEtsyUserId(data.access_token);
  const expiresIn = data && data.expires_in;

  if (
    !etsyUserId ||
    typeof data.refresh_token !== "string" || !data.refresh_token ||
    String(data.token_type).toLowerCase() !== "bearer" ||
    !Number.isInteger(expiresIn) || expiresIn <= 0
  ) {
    throw new EtsyOAuthError("invalid_response");
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn,
    etsyUserId,
    // null = Etsy did not send it; nothing is assumed.
    scopes: typeof data.scope === "string" ? data.scope : null
  };
}

async function requestToken(form, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(ETSY_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json"
      },
      body: new URLSearchParams(form).toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS)
    });
  } catch (err) {
    const timedOut = err && (err.name === "TimeoutError" || err.name === "AbortError");
    throw new EtsyOAuthError(timedOut ? "timeout" : "network_error");
  }

  let data = null;
  try {
    data = await response.json();
  } catch (_) {
    data = null;
  }

  if (response.status === 429) throw new EtsyOAuthError("rate_limited", 429);
  if (response.status >= 500) throw new EtsyOAuthError("upstream_error", response.status);

  if (!response.ok) {
    const oauthError = data && KNOWN_OAUTH_ERRORS.has(data.error) ? data.error : null;
    throw new EtsyOAuthError(
      oauthError === "invalid_grant" ? "invalid_grant" : "rejected",
      response.status
    );
  }

  return readTokenResponse(data);
}

export async function exchangeAuthorizationCode({
  clientId, code, codeVerifier, fetchImpl = (url, init) => fetch(url, init)
}) {
  if (!clientId || !code || !codeVerifier) throw new EtsyOAuthError("invalid_input");

  return requestToken({
    grant_type: "authorization_code",
    client_id: clientId,
    redirect_uri: ETSY_REDIRECT_URI,
    code,
    code_verifier: codeVerifier
  }, fetchImpl);
}

export async function refreshTokens({
  clientId, refreshToken, fetchImpl = (url, init) => fetch(url, init)
}) {
  if (!clientId || !refreshToken) throw new EtsyOAuthError("invalid_input");

  // Etsy's parameter table says grant_type=refresh_token (one example on the
  // same page differs). To be confirmed in the owner-only live test.
  return requestToken({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshToken
  }, fetchImpl);
}
