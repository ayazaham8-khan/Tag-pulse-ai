(function () {
  "use strict";

  // Same public values as the main page, so the existing sign-in is reused.
  var SUPABASE_URL = "https://sjhjoapislwdhtqpbotz.supabase.co";
  var SUPABASE_PUBLISHABLE_KEY = "sb_publishable_GwuI7pu4wcqiJUIZlG6lmg_WKpE-16M";
  var AUTHORIZE_PREFIX = "https://www.etsy.com/oauth/connect?";
  // Version of the consent wording in index.html. Must equal
  // ETSY_CONSENT_VERSION in functions/_shared/etsy-consent.js.
  var CONSENT_VERSION = "etsy-1";

  var RESULTS = {
    wrong_account: "You are signed in to a different TagPulse account than the one that started this. Nothing was saved. Please connect again.",
    consent_required: "Your consent is no longer current. Nothing was saved. Please review and connect again.",
    denied: "Access was not granted on Etsy.",
    expired: "This connection attempt expired, was already used, or was started in another browser. Please try again.",
    account_in_use: "That Etsy account is already connected to another TagPulse account.",
    cancelled: "This attempt was cancelled by a disconnect or a newer attempt.",
    not_configured: "Etsy is not configured on the server yet.",
    failed: "Connection failed. Please try again."
  };
  var ERRORS = {
    unauthorized: "Please sign in on the main TagPulse AI page, then reload this page.",
    etsy_not_enabled_for_account: "Etsy connection is not enabled for this account.",
    etsy_not_configured: "Etsy is not configured on the server yet.",
    consent_required: "Please tick both boxes.",
    consent_outdated: "The consent text has changed. Reload this page and review it again.",
    etsy_consent_withdraw_failed: "The Etsy connection was removed, but withdrawing consent failed. Press the button again.",
    wrong_origin: "Open this page on tag-pulse-ai.pages.dev (not a preview link)."
  };

  var $ = function (id) { return document.getElementById(id); };
  var client = null;
  var working = false;

  function say(text) { $("message").textContent = text; }

  function updateButtons() {
    ["statusBtn", "refreshBtn", "disconnectBtn"].forEach(function (id) { $(id).disabled = working; });
    $("connectBtn").disabled = working || !($("accountCheck").checked && $("termsCheck").checked);
  }

  async function session() {
    return (await client.auth.getSession()).data.session;
  }

  async function call(path, body) {
    var current = await session();
    if (!current) return { ok: false, data: { error: "unauthorized" } };
    var res = await fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + current.access_token
      },
      credentials: "same-origin",
      cache: "no-store",
      body: JSON.stringify(body || {})
    });
    var data = {};
    try { data = await res.json(); } catch (_) {}
    return { ok: res.ok, data: data };
  }

  function describeError(data) {
    var text = ERRORS[data.error] || "Request failed (" + (data.error || "unknown") + ").";
    return data.reason ? text + " Reason: " + data.reason : text;
  }

  function time(seconds) { return new Date(seconds * 1000).toLocaleString(); }

  function show(data) {
    var c = data.connection || {};
    var current = Boolean(data.consent && data.consent.current);
    var active = Boolean(c.connected && c.status === "active");

    if (c.connected) {
      $("connectedTitle").textContent = !active ? "Reconnect required"
        : current ? "Etsy account connected" : "Please review and accept again";
      var lines = [
        "Etsy user ID: " + c.etsyUserId,
        "Permission: " + (c.scopes || "(not reported)"),
        "Access token expires: " + time(c.accessExpiresAt),
        "Last updated: " + time(c.updatedAt)
      ];
      if (data.refresh) {
        lines.push("Refresh test: " + data.refresh.result +
          (data.refresh.reason ? " (" + data.refresh.reason + ")" : ""));
      }
      $("details").textContent = lines.join("\n");
    }
    $("connected").hidden = !c.connected;
    $("refreshBtn").hidden = !(active && current && data.configured);
    // Offer the consent form whenever a new connection is needed.
    $("confirm").hidden = !data.configured || (active && current);
  }

  function hidePanels() {
    $("connected").hidden = true;
    $("confirm").hidden = true;
  }

  async function loadStatus(body) {
    var r = await call("/api/etsy/status", body);
    if (!r.ok) { hidePanels(); say(describeError(r.data)); return null; }
    show(r.data);
    return r.data;
  }

  function summary(data) {
    if (!data.configured) return ERRORS.etsy_not_configured;
    if (!data.connection.connected) return "No Etsy account is connected.";
    if (data.connection.status !== "active") return "Your Etsy connection needs to be made again.";
    if (!data.consent.current) return "Your consent is needed before this connection can be used again.";
    return "Etsy is connected.";
  }

  async function run(action) {
    working = true;
    updateButtons();
    try {
      await action();
    } catch (_) {
      say("Network error. Please try again.");
    }
    working = false;
    updateButtons();
  }

  $("accountCheck").addEventListener("change", updateButtons);
  $("termsCheck").addEventListener("change", updateButtons);

  $("connectBtn").addEventListener("click", function () {
    if (working || !($("accountCheck").checked && $("termsCheck").checked)) return;
    run(async function () {
      say("Opening Etsy…");
      var r = await call("/api/etsy/connect", {
        confirm_account: $("accountCheck").checked,
        accept_terms: $("termsCheck").checked,
        consent_version: CONSENT_VERSION
      });
      var url = r.data.authorization_url;
      if (!r.ok || typeof url !== "string" || url.indexOf(AUTHORIZE_PREFIX) !== 0) {
        say(describeError(r.data));
        return;
      }
      window.location.assign(url);
    });
  });

  $("statusBtn").addEventListener("click", function () {
    run(async function () { var d = await loadStatus(); if (d) say(summary(d)); });
  });

  $("refreshBtn").addEventListener("click", function () {
    run(async function () {
      if (await loadStatus({ action: "refresh" })) say("Refresh test finished.");
    });
  });

  $("disconnectBtn").addEventListener("click", function () {
    if (!window.confirm("Disconnect Etsy and withdraw your consent?")) return;
    run(async function () {
      var r = await call("/api/etsy/disconnect");
      if (!r.ok) {
        if (r.data.disconnected) await loadStatus(); // tokens are already gone
        say(describeError(r.data));
        return;
      }
      $("accountCheck").checked = false;
      $("termsCheck").checked = false;
      await loadStatus();
      say("Disconnected and consent withdrawn. To remove the app's access on Etsy too, check the connected apps in your Etsy account settings.");
    });
  });

  // Returning with the browser's Back button must not restore ticked boxes.
  window.addEventListener("pageshow", function (event) {
    if (event.persisted) window.location.reload();
  });

  run(async function () {
    if (window.top !== window.self) { say("Open this page directly, not inside a frame."); return new Promise(function () {}); }

    var returned = new URLSearchParams(window.tpEtsyReturn || "");
    window.tpEtsyReturn = "";
    var result = new URLSearchParams(window.location.search).get("etsy");
    if (result !== null) window.history.replaceState(null, "", window.location.pathname);

    if (!window.supabase) { say("Sign-in library did not load. Reload the page."); return; }
    client = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
    });

    var signedIn = await session();
    if (!signedIn) { say(ERRORS.unauthorized); return; }
    $("email").textContent = (signedIn.user && signedIn.user.email) || "(email not available)";
    // Any signed-in user may remove their own stored data and withdraw.
    $("manage").hidden = false;

    var failure = null;
    var connectedNow = false;
    if (returned.has("state")) {
      say("Finishing connection…");
      var body = {};
      returned.forEach(function (value, name) { body[name] = value; });
      var r = await call("/api/etsy/callback", body);
      // "connected" is only ever believed from this server answer.
      if (r.ok) { connectedNow = r.data.result === "connected"; result = r.data.result; }
      else { result = null; failure = describeError(r.data) + " Then connect again."; }
    }

    var data = await loadStatus();
    if (failure) say(failure);
    else if (connectedNow && data && data.connection.connected) {
      say("Etsy account connected. Etsy user ID: " + data.connection.etsyUserId + ".");
    }
    else if (result !== null && Object.prototype.hasOwnProperty.call(RESULTS, result)) say(RESULTS[result]);
    else if (data) say(summary(data));
  });
})();
