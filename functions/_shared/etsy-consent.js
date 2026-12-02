/**
 * TagPulse AI — Etsy consent records (D1 table etsy_consents only).
 *
 * userId must always come from a verified Supabase session or a consumed
 * OAuth state row. Rows are never deleted or rewritten except to mark them
 * withdrawn, so older versions stay as audit history.
 *
 * Only exports helpers, so Cloudflare Pages creates no route for it.
 */

import { ETSY_SCOPES } from "./etsy-oauth.js";

// Bump this whenever the consent wording, the Etsy sections of the Privacy
// Policy or Terms, the scope, or the use of Etsy data changes. The same value
// is in public/etsy-connect/etsy-connect.js, next to the wording it covers.
// Only this version is valid; every user then has to accept again.
export const ETSY_CONSENT_VERSION = "etsy-1";

const nowSeconds = () => Math.floor(Date.now() / 1000);

function requireUser(userId) {
  if (typeof userId !== "string" || !userId) throw new Error("etsy consent: invalid input");
}

/** Records acceptance of the current version. A duplicate keeps the first row. */
export async function recordConsent(db, { userId, now = nowSeconds() }) {
  requireUser(userId);
  await db.prepare(
    "INSERT INTO etsy_consents (user_id, consent_version, disclosed_scopes, accepted_at) " +
    "VALUES (?, ?, ?, ?) " +
    "ON CONFLICT (user_id, consent_version) WHERE withdrawn_at IS NULL DO NOTHING"
  ).bind(userId, ETSY_CONSENT_VERSION, ETSY_SCOPES, now).run();
}

/** True only for an unwithdrawn acceptance of the current version and scope. */
export async function hasCurrentConsent(db, userId) {
  requireUser(userId);
  const row = await db.prepare(
    "SELECT id FROM etsy_consents WHERE user_id = ? AND consent_version = ? " +
    "AND disclosed_scopes = ? AND withdrawn_at IS NULL"
  ).bind(userId, ETSY_CONSENT_VERSION, ETSY_SCOPES).first();
  return Boolean(row);
}

/** Withdraws every active acceptance of this user, whatever its version. */
export async function withdrawConsent(db, { userId, now = nowSeconds() }) {
  requireUser(userId);
  await db.prepare(
    "UPDATE etsy_consents SET withdrawn_at = ?, withdrawal_reason = 'disconnect' " +
    "WHERE user_id = ? AND withdrawn_at IS NULL"
  ).bind(now, userId).run();
}
