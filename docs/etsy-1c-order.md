# Phase 1C: migration and code order, and rollback

This records the ORDER only. It is not a step-by-step deployment guide.

## Order
1. Run `migrations/0002_etsy_consents.sql` on the production D1 database and
   confirm the table `etsy_consents` and index `idx_etsy_consents_active` exist.
   The currently deployed code ignores them.
2. Release the code. Preferred: all file changes and the deletion reach `main`
   in ONE merge, so only one production build contains Phase 1C.
3. If files must be committed one at a time, keep this order (each commit
   builds and deploys):
   1. `functions/_shared/etsy-consent.js`
   2. `public/etsy-connect/early.js`, `etsy-connect.js`, `etsy-connect.css`,
      `public/etsy-integration.js`
   3. `public/privacy/index.html`, `public/terms/index.html`
   4. `functions/api/etsy/disconnect.js`, `status.js`, `callback.js`
   5. `functions/api/etsy/connect.js` and immediately after it
      `public/etsy-connect/index.html`
   6. `public/index.html`
   7. `public/_headers` (only after the new Etsy page is live; its policy
      blocks the old page's inline script)
   8. `tests/*`, `docs/*`, delete `public/etsy-connect/keygen.html`

One file at a time, Etsy Connect and refresh do not work from the first route
change in step 4 until step 5 is complete. Do not test them in between.

If the code goes out before the migration, Etsy connect and status fail, and
disconnect removes tokens but reports a withdrawal error.

## After release
An existing connection has no consent row, so it shows "consent needed" and
refresh is blocked until the user accepts and connects again.

## Rollback
1. Restore the previous (pre-1C) deployment. If reverting in Git instead,
   revert the single merge, or ALL Phase 1C commits newest first. Leave the
   table; the old code ignores it.
2. The old code does not record withdrawals. BEFORE releasing Phase 1C again,
   require everyone to accept again:

       UPDATE etsy_consents
       SET withdrawn_at = unixepoch(), withdrawal_reason = 'rollback'
       WHERE withdrawn_at IS NULL;

3. Do not DROP the table: it is the consent audit history.

## Changing the consent version
Change `ETSY_CONSENT_VERSION` and `CONSENT_VERSION` (etsy-connect.js) together
with the wording and the legal pages. Old rows remain and stop being valid.
Never reuse an earlier version string, because its rows would become valid
again. To undo a wording change, release a NEW version.
Any new code that uses Etsy tokens must check `hasCurrentConsent` first.
