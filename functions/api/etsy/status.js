/**
 * POST /api/etsy/status
 * Returns the signed-in user's own connection status. Never returns tokens.
 *
 * Optional body {"action":"refresh"} forces one token refresh, so rotation can
 * be tested live by the allowed owner account. No shop or listing data is
 * requested from Etsy.
 */

import { getConnectionStatus, refreshConnection } from "../../_shared/etsy-store.js";
import {
  authorizePost, configProblem, json, keystring, logProblem
} from "../../_shared/etsy-http.js";

export async function onRequestPost(context) {
  const auth = await authorizePost(context);
  if (auth.response) return auth.response;

  const { request, env } = context;

  let body = null;
  try {
    body = await request.json();
  } catch (_) {
    body = null; // no body means a plain status check
  }
  const wantsRefresh = Boolean(body && body.action === "refresh");

  try {
    const problem = await configProblem(env);
    let refresh;

    if (wantsRefresh) {
      if (problem) return json({ error: "etsy_not_configured", reason: problem }, 503);
      const work = refreshConnection(env.DB, env, {
        userId: auth.userId, clientId: keystring(env), force: true
      });
      // A rotated token must be saved even if the browser goes away.
      if (context.waitUntil) context.waitUntil(work.catch(() => {}));
      refresh = await work;
    }

    return json({
      configured: !problem,
      ...(problem ? { reason: problem } : {}),
      connection: await getConnectionStatus(env.DB, auth.userId),
      ...(refresh ? { refresh } : {})
    });
  } catch (err) {
    logProblem("status", err);
    return json({ error: "etsy_status_failed" }, 500);
  }
}
