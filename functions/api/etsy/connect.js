/**
 * POST /api/etsy/connect
 * Starts the OAuth flow: stores state + PKCE verifier for the signed-in user,
 * binds the flow to this browser with a cookie, and returns Etsy's URL.
 */

import {
  buildAuthorizationUrl, createPkcePair, randomUrlToken
} from "../../_shared/etsy-oauth.js";
import { saveOAuthState } from "../../_shared/etsy-store.js";
import {
  authorizePost, bindingCookie, configProblem, json, keystring, logProblem
} from "../../_shared/etsy-http.js";

export async function onRequestPost(context) {
  const auth = await authorizePost(context);
  if (auth.response) return auth.response;

  const { env } = context;
  const problem = await configProblem(env);
  if (problem) return json({ error: "etsy_not_configured", reason: problem }, 503);

  try {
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
