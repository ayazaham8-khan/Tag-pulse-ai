/**
 * POST /api/etsy/disconnect
 * "Disconnect and withdraw consent": deletes the signed-in user's stored Etsy
 * tokens and pending flows first, then marks their consent rows withdrawn.
 * Safe to repeat. Needs no Etsy configuration. It does not revoke the grant on
 * Etsy's side.
 */

import { deleteConnection } from "../../_shared/etsy-store.js";
import { withdrawConsent } from "../../_shared/etsy-consent.js";
import { authorizePost, clearedCookie, json, logProblem } from "../../_shared/etsy-http.js";

export async function onRequestPost(context) {
  const auth = await authorizePost(context, { requireAllowed: false });
  if (auth.response) return auth.response;

  const { DB } = context.env;
  const cookie = { "Set-Cookie": clearedCookie() };

  let removed;
  try {
    ({ removed } = await deleteConnection(DB, auth.userId));
  } catch (err) {
    logProblem("disconnect", err);
    return json({ error: "etsy_disconnect_failed" }, 500);
  }

  try {
    await withdrawConsent(DB, { userId: auth.userId });
    // Catches anything saved between the first delete and the withdrawal.
    removed = (await deleteConnection(DB, auth.userId)).removed || removed;
  } catch (err) {
    logProblem("consent withdrawal", err);
    return json({ error: "etsy_consent_withdraw_failed", disconnected: true }, 500, cookie);
  }

  return json({ disconnected: true, removed, consent_withdrawn: true }, 200, cookie);
}
