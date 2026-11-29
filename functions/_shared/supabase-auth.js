/**
 * TagPulse AI — Supabase access-token verification for the Etsy code only.
 *
 * Same check the existing API routes perform (GET /auth/v1/user). Those
 * routes keep their own copies and are not changed.
 *
 * No project URL or key is written in this file: the caller passes them in.
 *
 * Only exports helpers, so Cloudflare Pages creates no route for it.
 */

const AUTH_TIMEOUT_MS = 10000;

function readBearerToken(request) {
  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  return token || null;
}

/**
 * Returns { id } for a valid session, otherwise null. Fails closed: missing
 * configuration, network errors and unexpected responses all give null.
 *
 * The user id comes ONLY from Supabase's answer, never from the request body
 * or query string.
 */
export async function getVerifiedSupabaseUser(request, options) {
  const {
    supabaseUrl,
    publishableKey,
    fetchImpl = (url, init) => fetch(url, init)
  } = options || {};

  if (!supabaseUrl || !publishableKey) return null;
  if (!String(supabaseUrl).startsWith("https://")) return null;

  const token = readBearerToken(request);
  if (!token) return null;

  try {
    const response = await fetchImpl(
      String(supabaseUrl).replace(/\/+$/, "") + "/auth/v1/user",
      {
        method: "GET",
        headers: {
          "Accept": "application/json",
          "apikey": publishableKey,
          "Authorization": "Bearer " + token
        },
        redirect: "manual",
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS)
      }
    );

    if (!response.ok) return null;

    const data = await response.json();
    if (!data || typeof data.id !== "string" || !data.id) return null;

    return { id: data.id };
  } catch (_) {
    // The error object is deliberately not logged: it could echo headers.
    console.warn("Etsy auth: Supabase verification request failed");
    return null;
  }
}
