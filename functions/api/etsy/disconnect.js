/**
 * POST /api/etsy/disconnect
 * Deletes the signed-in user's stored Etsy tokens and pending flows. Needs no
 * Etsy configuration. It does not revoke the grant on Etsy's side.
 */

import { deleteConnection } from "../../_shared/etsy-store.js";
import { authorizePost, clearedCookie, json, logProblem } from "../../_shared/etsy-http.js";

export async function onRequestPost(context) {
  const auth = await authorizePost(context, { requireAllowed: false });
  if (auth.response) return auth.response;

  try {
    const { removed } = await deleteConnection(context.env.DB, auth.userId);
    return json({ disconnected: true, removed }, 200, { "Set-Cookie": clearedCookie() });
  } catch (err) {
    logProblem("disconnect", err);
    return json({ error: "etsy_disconnect_failed" }, 500);
  }
}
