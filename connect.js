/**
 * POST /api/etsy/connect
 * Body: { confirm_account: true, accept_terms: true, consent_version }
 * Records the signed-in user's consent, then starts the OAuth flow: stores
 * state + PKCE verifier, binds the flow to this browser with a cookie, and
 * returns Etsy's URL.
 */

import {
  buildAuthorizationUrl, createPkcePair, randomUrlToken
} from "../../_shared/etsy-oauth.js";
import { saveOAuthState } from "../../_shared/etsy-store.js";
import { ETSY_CONSENT_VERSION, recordConsent } from "../../_shared/etsy-consent.js";
import {
  authorizePost, bindingCookie, configProblem, json, keystring, logProblem
} from "../../_shared/etsy-http.js";

export async function onRequestPost(context) {
  const auth = await authorizePost(context);
  if (auth.response) return auth.response;

  const { request, env } = context;
  const problem = await configProblem(env);
  if (problem) return json({ error: "etsy_not_configured", reason: problem }, 503);

  let body = null;
  try {
    body = await request.json();
  } catch (_) {
    body = null;
  }
  if (!body || body.confirm_account !== true || body.accept_terms !== true) {
    return json({ error: "consent_required" }, 400);
  }
  if (body.consent_version !== ETSY_CONSENT_VERSION) {
    return json({ error: "consent_outdated" }, 409);
  }

  try {
    await recordConsent(env.DB, { userId: auth.userId });

    const state = randomUrlToken();
    const bindingValue = randomUrlToken();
    const { codeVerifier, codeChallenge } = await createPkcePair();

    await saveOAuthState(env.DB, env, {
      userId: auth.userId, state, bindingValue, codeVerifier
    });

    const authorizationUrl = buildAuthorizationUrl({
      clientId: keystring(env), state, codeChallenge
    });

    return json(
      { authorization_url: authorizationUrl },
      200,
      { "Set-Cookie": bindingCookie(bindingValue) }
    );
  } catch (err) {
    logProblem("connect", err);
    return json({ error: "etsy_connect_failed" }, 500);
  }
}
