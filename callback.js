/**
 * /api/etsy/callback — two steps, so a connection is saved only for the user
 * who is signed in when it completes.
 *
 * GET   Etsy redirects the browser here. There is no Authorization header, so
 *       nothing is consumed, exchanged or stored. state and code are passed to
 *       the connect page in the URL fragment, which is not sent to any server.
 *
 * POST  The page sends them back with the Supabase session. The flow must match
 *       the state, this browser's cookie AND the signed-in user.
 *
 * Nothing from the request is logged.
 */

import {
  ETSY_REDIRECT_URI, exchangeAuthorizationCode, parseCallbackParams
} from "../../_shared/etsy-oauth.js";
import { consumeOAuthState, saveConnection } from "../../_shared/etsy-store.js";
import { hasCurrentConsent } from "../../_shared/etsy-consent.js";
import {
  authorizePost, clearedCookie, configProblem, isAppOrigin, json, keystring,
  logProblem, readBindingCookie, redirect
} from "../../_shared/etsy-http.js";

const PAGE = "/etsy-connect/";

export async function onRequestGet({ request }) {
  const fail = (result) => redirect(PAGE + "?etsy=" + result);

  if (!isAppOrigin(request)) return fail("failed");

  const params = parseCallbackParams(request.url);
  if (!params.state) return fail("failed");
  if (!readBindingCookie(request)) return fail("expired");

  const forward = new URLSearchParams({ state: params.state });
  if (params.ok) forward.set("code", params.code);
  else forward.set("error", params.reason === "denied" ? "access_denied" : "other");

  return redirect(PAGE + "#" + forward.toString());
}

export async function onRequestPost(context) {
  const auth = await authorizePost(context);
  if (auth.response) return auth.response;

  const { request, env } = context;

  // The cookie is cleared only on success. After a failure a newer flow may
  // already own it; otherwise it expires by itself and its state is unusable.
  const done = (result, headers) => json({ result }, 200, headers);

  let body = null;
  try {
    body = await request.json();
  } catch (_) {
    body = null;
  }

  const query = new URLSearchParams();
  for (const name of ["state", "code", "error"]) {
    if (body && typeof body[name] === "string") query.set(name, body[name]);
  }
  const params = parseCallbackParams(ETSY_REDIRECT_URI + "?" + query.toString());
  if (!params.state) return done("failed");

  const bindingValue = readBindingCookie(request);
  if (!bindingValue) return done("expired");

  const problem = await configProblem(env);
  if (problem) return json({ error: "etsy_not_configured", reason: problem }, 503);

  const complete = async () => {
    const flow = await consumeOAuthState(env.DB, env, {
      state: params.state, bindingValue
    });
    if (!flow) return done("expired"); // unknown, replayed, expired or another browser

    // Someone else is signed in now: the flow is burned and nothing is saved.
    if (flow.userId !== auth.userId) return done("wrong_account");

    if (!params.ok) return done(params.reason === "denied" ? "denied" : "failed");

    // Withdrawn, or the required version changed, since the flow was started.
    if (!(await hasCurrentConsent(env.DB, auth.userId))) return done("consent_required");

    const tokens = await exchangeAuthorizationCode({
      clientId: keystring(env),
      code: params.code,
      codeVerifier: flow.codeVerifier
    });

    await saveConnection(env.DB, env, {
      userId: auth.userId, stateHash: flow.stateHash, tokens
    });

    return done("connected", { "Set-Cookie": clearedCookie() });
  };

  const work = complete().catch((err) => {
    logProblem("callback", err);
    if (err && err.code === "etsy_account_in_use") return done("account_in_use");
    if (err && err.code === "flow_superseded") return done("cancelled");
    return done("failed");
  });
  // Lets the token write finish even if the browser goes away mid-request.
  if (context.waitUntil) context.waitUntil(work);
  return work;
}
