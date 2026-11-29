/**
 * TagPulse AI — encryption for Etsy tokens (AES-256-GCM, Web Crypto).
 *
 * Configuration (Cloudflare, added in a later phase — never in source code):
 *   ETSY_TOKEN_KEY_VERSION   which key encrypts NEW values, e.g. 1
 *   ETSY_TOKEN_KEY_V<n>      secret: 64 hex characters (32 random bytes)
 *
 * Rotation: add ETSY_TOKEN_KEY_V2, set ETSY_TOKEN_KEY_VERSION to 2. New
 * writes use V2; old rows stay readable while V1 remains configured.
 *
 * Every ciphertext is bound to (key version, field, user id) as additional
 * authenticated data, so a value copied to another user or column cannot be
 * decrypted. Fails closed: there is no plaintext fallback.
 *
 * Only exports helpers, so Cloudflare Pages creates no route for it.
 */

const KEY_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const IV_BYTES = 12;

/** code: "key_missing" | "key_invalid" | "invalid_input" | "decrypt_failed" */
export class EtsyCryptoError extends Error {
  constructor(code) {
    super("Etsy crypto error: " + code); // never includes keys or values
    this.name = "EtsyCryptoError";
    this.code = code;
  }
}

export function bytesToBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(text) {
  const base64 = String(text).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function getCurrentKeyVersion(env) {
  const raw = String((env && env.ETSY_TOKEN_KEY_VERSION) ?? "").trim();
  if (!raw) throw new EtsyCryptoError("key_missing");
  if (!/^[1-9][0-9]{0,3}$/.test(raw)) throw new EtsyCryptoError("key_invalid");
  return Number(raw);
}

async function loadKey(env, version) {
  const hex = env && env["ETSY_TOKEN_KEY_V" + version];
  if (!hex) throw new EtsyCryptoError("key_missing");

  const clean = String(hex).trim();
  if (!KEY_HEX_PATTERN.test(clean)) throw new EtsyCryptoError("key_invalid");

  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }

  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Throws unless the current encryption key is configured and well formed. */
export async function assertEncryptionReady(env) {
  await loadKey(env, getCurrentKeyVersion(env));
}

function additionalData(version, context) {
  const { userId, field } = context || {};
  if (typeof userId !== "string" || !userId || typeof field !== "string" || !field) {
    throw new EtsyCryptoError("invalid_input");
  }
  return new TextEncoder().encode(
    JSON.stringify(["tagpulse-etsy", version, field, userId])
  );
}

/** context = { userId, field } → { ciphertext, iv, keyVersion } */
export async function encryptSecret(env, plaintext, context) {
  if (typeof plaintext !== "string" || !plaintext) {
    throw new EtsyCryptoError("invalid_input");
  }

  const keyVersion = getCurrentKeyVersion(env);
  const key = await loadKey(env, keyVersion);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES)); // fresh every time

  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: additionalData(keyVersion, context) },
    key,
    new TextEncoder().encode(plaintext)
  );

  return {
    ciphertext: bytesToBase64Url(new Uint8Array(encrypted)),
    iv: bytesToBase64Url(iv),
    keyVersion
  };
}

/** record = { ciphertext, iv, keyVersion }, context = { userId, field } */
export async function decryptSecret(env, record, context) {
  const keyVersion = Number(record && record.keyVersion);
  if (!Number.isInteger(keyVersion) || keyVersion < 1) {
    throw new EtsyCryptoError("decrypt_failed");
  }

  const key = await loadKey(env, keyVersion);
  const aad = additionalData(keyVersion, context);

  try {
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64UrlToBytes(record.iv), additionalData: aad },
      key,
      base64UrlToBytes(record.ciphertext)
    );
    return new TextDecoder().decode(decrypted);
  } catch (_) {
    throw new EtsyCryptoError("decrypt_failed");
  }
}
