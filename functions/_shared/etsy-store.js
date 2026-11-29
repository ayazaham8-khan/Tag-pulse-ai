/**
 * TagPulse AI — D1 storage for Etsy OAuth states and connections.
 *
 * Touches ONLY etsy_oauth_states and etsy_connections.
 *
 * userId must always come from a verified Supabase session, or from a state
 * row consumed by consumeOAuthState(). Never from request input.
 *
 * Only exports helpers, so Cloudflare Pages creates no route for it.
 */

import { assertEncryptionReady, encryptSecret, decryptSecret } from "./etsy-crypto.js";
import { STATE_TTL_SECONDS, sha256Base64Url, refreshTokens } from "./etsy-oauth.js";

const REFRESH_LOCK_SECONDS = 60; // far longer than the 10s token request timeout
const REFRESH_EARLY_SECONDS = 120;
const SAVE_ATTEMPTS = 3;
const EXCHANGE_GRACE_SECONDS = 60;

/** code: "invalid_input" | "etsy_account_in_use" | "flow_superseded" */
export class EtsyStoreError extends Error {
  constructor(code) {
    super("Etsy store error: " + code);
    this.name = "EtsyStoreError";
    this.code = code;
  }
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

function requireText(...values) {
  if (values.some((value) => typeof value !== "string" || !value)) {
    throw new EtsyStoreError("invalid_input");
  }
}

const changesOf = (result) => (result && result.meta && result.meta.changes) || 0;

/* ------------------------------------------------------------------ states */

/** Starts a flow. A user has at most one pending flow; the newest wins. */
export async function saveOAuthState(db, env, {
  userId, state, bindingValue, codeVerifier, now = nowSeconds()
}) {
  requireText(userId, state, bindingValue, codeVerifier);

  const stateHash = await sha256Base64Url(state);
  const bindingHash = await sha256Base64Url(bindingValue);
  const verifier = await encryptSecret(env, codeVerifier, {
    userId, field: "pkce_verifier:" + stateHash
  });

  await db.batch([
    db.prepare("DELETE FROM etsy_oauth_states WHERE user_id = ? OR expires_at <= ?")
      .bind(userId, now),
    db.prepare(
      "INSERT INTO etsy_oauth_states (state_hash, user_id, binding_hash, " +
      "verifier_ciphertext, verifier_iv, key_version, created_at, expires_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(
      stateHash, userId, bindingHash, verifier.ciphertext, verifier.iv,
      verifier.keyVersion, now, now + STATE_TTL_SECONDS
    )
  ]);
}

/**
 * Single use. Succeeds only when the state AND the browser's cookie value
 * match an unused, unexpired row; the same statement marks it used, so a
 * replay or a simultaneous second callback gets null. A wrong cookie does not
 * consume the real user's pending flow.
 *
 * The used row stays until saveConnection() finishes the flow. If the user
 * disconnects or starts a newer flow meanwhile, the row is removed and this
 * flow can no longer save anything.
 *
 * Returns { userId, codeVerifier, stateHash } or null.
 */
export async function consumeOAuthState(db, env, {
  state, bindingValue, now = nowSeconds()
}) {
  if (typeof state !== "string" || !state) return null;
  if (typeof bindingValue !== "string" || !bindingValue) return null;

  const stateHash = await sha256Base64Url(state);
  const bindingHash = await sha256Base64Url(bindingValue);

  const row = await db.prepare(
    "UPDATE etsy_oauth_states SET consumed_at = ?, expires_at = MAX(expires_at, ?) " +
    "WHERE state_hash = ? AND binding_hash = ? AND expires_at > ? AND consumed_at IS NULL " +
    "RETURNING user_id, verifier_ciphertext, verifier_iv, key_version"
  ).bind(now, now + EXCHANGE_GRACE_SECONDS, stateHash, bindingHash, now).first();

  if (!row) return null;

  const codeVerifier = await decryptSecret(env, {
    ciphertext: row.verifier_ciphertext,
    iv: row.verifier_iv,
    keyVersion: row.key_version
  }, { userId: row.user_id, field: "pkce_verifier:" + stateHash });

  return { userId: row.user_id, codeVerifier, stateHash };
}

/* ------------------------------------------------------------- connections */

async function encryptTokens(env, userId, tokens) {
  const access = await encryptSecret(env, tokens.accessToken, {
    userId, field: "access_token"
  });
  const refresh = await encryptSecret(env, tokens.refreshToken, {
    userId, field: "refresh_token"
  });
  return { access, refresh };
}

/**
 * Finishes a flow: creates or replaces THIS user's connection, but only while
 * the consumed state row from consumeOAuthState() still exists. An Etsy
 * account already linked to a different TagPulse user is refused, never moved.
 */
export async function saveConnection(db, env, {
  userId, stateHash, tokens, now = nowSeconds()
}) {
  requireText(
    userId,
    stateHash,
    tokens && tokens.etsyUserId,
    tokens && tokens.accessToken,
    tokens && tokens.refreshToken
  );

  const { access, refresh } = await encryptTokens(env, userId, tokens);

  let results;
  try {
    const upsert = db.prepare(
      "INSERT INTO etsy_connections (user_id, etsy_user_id, " +
      "access_token_ciphertext, access_token_iv, refresh_token_ciphertext, " +
      "refresh_token_iv, key_version, access_expires_at, scopes, status, " +
      "token_version, connected_at, updated_at) " +
      "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ? " +
      "WHERE EXISTS (SELECT 1 FROM etsy_oauth_states " +
      "WHERE state_hash = ? AND user_id = ? AND consumed_at IS NOT NULL) " +
      "ON CONFLICT(user_id) DO UPDATE SET " +
      "etsy_user_id = excluded.etsy_user_id, " +
      "access_token_ciphertext = excluded.access_token_ciphertext, " +
      "access_token_iv = excluded.access_token_iv, " +
      "refresh_token_ciphertext = excluded.refresh_token_ciphertext, " +
      "refresh_token_iv = excluded.refresh_token_iv, " +
      "key_version = excluded.key_version, " +
      "access_expires_at = excluded.access_expires_at, " +
      "scopes = excluded.scopes, status = 'active', " +
      "token_version = etsy_connections.token_version + 1, " +
      "refresh_lock_id = NULL, refresh_lock_expires_at = NULL, " +
      "connected_at = excluded.connected_at, updated_at = excluded.updated_at"
    ).bind(
      userId, tokens.etsyUserId,
      access.ciphertext, access.iv, refresh.ciphertext, refresh.iv,
      access.keyVersion, now + tokens.expiresIn, tokens.scopes || "", now, now,
      stateHash, userId
    );
    const finish = db.prepare(
      "DELETE FROM etsy_oauth_states WHERE state_hash = ? AND user_id = ?"
    ).bind(stateHash, userId);

    results = await db.batch([upsert, finish]); // one transaction
  } catch (err) {
    if (/UNIQUE constraint failed: etsy_connections\.etsy_user_id/i.test(String(err && err.message))) {
      throw new EtsyStoreError("etsy_account_in_use");
    }
    throw err;
  }

  if (changesOf(results[0]) === 0) throw new EtsyStoreError("flow_superseded");
}

function readRow(db, userId) {
  return db.prepare("SELECT * FROM etsy_connections WHERE user_id = ?")
    .bind(userId).first();
}

/** Safe to send to the browser: never contains tokens or ciphertext. */
export async function getConnectionStatus(db, userId) {
  requireText(userId);
  const row = await readRow(db, userId);
  if (!row) return { connected: false };

  return {
    connected: true,
    status: row.status,
    etsyUserId: row.etsy_user_id,
    scopes: row.scopes,
    accessExpiresAt: row.access_expires_at,
    connectedAt: row.connected_at,
    updatedAt: row.updated_at
  };
}

/**
 * Disconnect: removes this user's stored tokens and pending flows. Needs no
 * encryption key, so it works even when decryption is broken. It does not
 * revoke access on Etsy's side.
 */
export async function deleteConnection(db, userId) {
  requireText(userId);
  const results = await db.batch([
    db.prepare("DELETE FROM etsy_connections WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM etsy_oauth_states WHERE user_id = ?").bind(userId)
  ]);
  return { removed: changesOf(results[0]) > 0 };
}

/* ----------------------------------------------------------------- refresh */

// Both helpers act only while this caller still holds the lock on the same
// token version, so they can never overwrite a newer connection.
async function releaseLock(db, userId, lockId, version) {
  try {
    await db.prepare(
      "UPDATE etsy_connections SET refresh_lock_id = NULL, refresh_lock_expires_at = NULL " +
      "WHERE user_id = ? AND refresh_lock_id = ? AND token_version = ?"
    ).bind(userId, lockId, version).run();
  } catch (_) {
    console.warn("Etsy refresh: lock release failed; it will expire");
  }
}

async function markReconnectRequired(db, userId, lockId, version, now) {
  try {
    const result = await db.prepare(
      "UPDATE etsy_connections SET status = 'reconnect_required', updated_at = ?, " +
      "refresh_lock_id = NULL, refresh_lock_expires_at = NULL " +
      "WHERE user_id = ? AND refresh_lock_id = ? AND token_version = ?"
    ).bind(now, userId, lockId, version).run();
    return changesOf(result) > 0; // false = the row was removed or replaced
  } catch (_) {
    console.warn("Etsy refresh: could not mark reconnect_required");
    return null; // unknown: the write itself failed
  }
}

/**
 * Refreshes one user's tokens, allowing only one refresh at a time.
 *
 * Returns { result, reason? } with result:
 *   "refreshed"          new tokens saved
 *   "still_valid"        no refresh needed
 *   "busy"               another refresh holds the lock
 *   "not_connected"
 *   "reconnect_required" the seller has to connect again
 *   "temporary_failure"  stored tokens kept; try later
 *   "superseded"         disconnected or reconnected meanwhile; discarded
 *
 * Throws EtsyCryptoError if the current key is not usable, BEFORE Etsy is
 * called. A value that cannot be decrypted returns reconnect_required without
 * changing the row, so restoring a wrongly replaced key recovers it.
 */
export async function refreshConnection(db, env, {
  userId, clientId, force = false, fetchImpl, now = nowSeconds()
}) {
  requireText(userId, clientId);

  const row = await readRow(db, userId);
  if (!row) return { result: "not_connected" };
  if (row.status !== "active") return { result: "reconnect_required" };
  if (!force && row.access_expires_at - now > REFRESH_EARLY_SECONDS) {
    return { result: "still_valid" };
  }

  await assertEncryptionReady(env);

  const version = row.token_version;
  const lockId = crypto.randomUUID();
  const lock = await db.prepare(
    "UPDATE etsy_connections SET refresh_lock_id = ?, refresh_lock_expires_at = ? " +
    "WHERE user_id = ? AND status = 'active' AND token_version = ? " +
    // token_version restarts after a reconnect; the random-IV ciphertext cannot repeat.
    "AND refresh_token_ciphertext = ? " +
    "AND (refresh_lock_id IS NULL OR refresh_lock_expires_at <= ?)"
  ).bind(
    lockId, now + REFRESH_LOCK_SECONDS, userId, version, row.refresh_token_ciphertext, now
  ).run();

  if (changesOf(lock) === 0) return { result: "busy" };

  let currentRefreshToken;
  try {
    currentRefreshToken = await decryptSecret(env, {
      ciphertext: row.refresh_token_ciphertext,
      iv: row.refresh_token_iv,
      keyVersion: row.key_version
    }, { userId, field: "refresh_token" });
  } catch (err) {
    await releaseLock(db, userId, lockId, version);
    return { result: "reconnect_required", reason: err.code || "decrypt_failed" };
  }

  let tokens;
  try {
    tokens = await refreshTokens({
      clientId, refreshToken: currentRefreshToken, fetchImpl
    });
  } catch (err) {
    const reason = err.code || "unknown";
    if (reason === "invalid_grant") {
      const marked = await markReconnectRequired(db, userId, lockId, version, now);
      return { result: marked === false ? "superseded" : "reconnect_required", reason };
    }
    await releaseLock(db, userId, lockId, version);
    return { result: "temporary_failure", reason };
  }

  if (tokens.etsyUserId !== row.etsy_user_id) {
    const marked = await markReconnectRequired(db, userId, lockId, version, now);
    return {
      result: marked === false ? "superseded" : "reconnect_required",
      reason: "account_mismatch"
    };
  }

  const { access, refresh } = await encryptTokens(env, userId, tokens);
  const save = db.prepare(
    "UPDATE etsy_connections SET access_token_ciphertext = ?, access_token_iv = ?, " +
    "refresh_token_ciphertext = ?, refresh_token_iv = ?, key_version = ?, " +
    "access_expires_at = ?, scopes = ?, token_version = token_version + 1, " +
    "refresh_lock_id = NULL, refresh_lock_expires_at = NULL, updated_at = ? " +
    "WHERE user_id = ? AND refresh_lock_id = ? AND token_version = ?"
  ).bind(
    access.ciphertext, access.iv, refresh.ciphertext, refresh.iv, access.keyVersion,
    now + tokens.expiresIn, tokens.scopes ?? row.scopes, now,
    userId, lockId, version
  );

  // The newest refresh token must not be lost, so a failed write is retried.
  for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt++) {
    try {
      if (changesOf(await save.run()) > 0) return { result: "refreshed" };

      // Nothing matched: either an earlier attempt did commit, or the
      // connection was removed or replaced while Etsy was answering.
      const latest = await readRow(db, userId);
      const committed = latest && latest.refresh_token_ciphertext === refresh.ciphertext;
      return { result: committed ? "refreshed" : "superseded" };
    } catch (_) {
      console.warn("Etsy refresh: token save attempt " + attempt + " failed");
    }
  }

  // A write can commit even though its reply was lost, so look before deciding.
  let latest;
  try {
    latest = await readRow(db, userId);
  } catch (_) {
    latest = undefined; // unknown
  }
  if (latest !== undefined) {
    if (latest && latest.refresh_token_ciphertext === refresh.ciphertext) {
      return { result: "refreshed" };
    }
    if (!latest || latest.refresh_token_ciphertext !== row.refresh_token_ciphertext) {
      return { result: "superseded" };
    }
  }

  // The old refresh token is not assumed to remain usable.
  const marked = await markReconnectRequired(db, userId, lockId, version, now);
  if (marked === true || (marked === null && latest !== undefined)) {
    return { result: "reconnect_required", reason: "save_failed" };
  }
  return { result: "temporary_failure", reason: "save_unconfirmed" };
}
