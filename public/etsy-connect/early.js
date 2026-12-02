// Loaded before any external script: takes the values Etsy returned out of the
// address bar and keeps them in memory only.
window.tpEtsyReturn = window.location.hash.slice(1);
if (window.tpEtsyReturn) {
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
}
