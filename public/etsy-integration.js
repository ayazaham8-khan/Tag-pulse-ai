/*
 * TagPulse AI — Etsy entry inside the Account popup.
 * index.html calls window.TagPulseEtsy.onAccountOpen(accessToken). The entry
 * stays hidden unless the server confirms this account may use Etsy.
 */
(function () {
  "use strict";
  var latest = 0;

  function label(data) {
    var c = data.connection || {};
    if (!c.connected) return "Etsy: not connected";
    if (c.status !== "active") return "Etsy: reconnect required";
    if (!data.consent || !data.consent.current) return "Etsy: consent needed";
    return "Etsy: connected";
  }

  async function onAccountOpen(accessToken) {
    var request = ++latest;
    var entry = document.getElementById("etsyAccountEntry");
    var status = document.getElementById("etsyAccountStatus");
    if (!entry || !status) return;
    entry.classList.add("hidden");
    status.textContent = "";
    if (!accessToken) return;

    try {
      var res = await fetch("/api/etsy/status", {
        method: "POST",
        headers: { "Authorization": "Bearer " + accessToken, "Content-Type": "application/json" },
        cache: "no-store",
        body: "{}"
      });
      if (!res.ok) return;
      var data = await res.json();
      if (request !== latest) return; // a newer open (maybe another user) wins
      status.textContent = label(data);
      entry.classList.remove("hidden");
    } catch (_) {
      // The Account popup works as before without this entry.
    }
  }

  window.TagPulseEtsy = { onAccountOpen: onAccountOpen };
})();
