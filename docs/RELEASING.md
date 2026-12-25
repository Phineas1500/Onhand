# Releasing Onhand

Order matters: the published privacy copy must never describe less reading
than the shipped extension performs.

1. Verify the branch: `npm run build:extension`, then the full suite set
   (`test:browser-runtime-regressions`, `test:page-toolkit-regressions`,
   `test:routing-probe`, `test:agent-trajectory-eval`,
   `test:agent-runtime-modules`, `test:sidebar-regressions`,
   `website:check-tools`, `website:check-store`, `website:check-seo`,
   `smoke:browser-runtime`).
2. Bump the extension version and add its entry to
   `packages/browser-extension/whats-new.js`: one to three short lines a
   reader would notice, shown once in the side panel after the update, or an
   empty list when nothing visible changed. Packaging refuses a version without
   an entry. Run `npm run website:sync-store` after the store serves it (the
   badge lags until then — `website:check-store` tells you).
   Then `npm run free-tier:fixed-texts`, and commit what it changes: the new
   version's instructions and tools, for the Onhand Free Worker. Deploy that
   Worker before the store submission, so that Free answers of this version
   stay fast on slow connections ([FREE_TIER.md](FREE_TIER.md)). Packaging
   refuses a version whose texts are not in the file, and its last line says
   whether the deployed Worker has them. Do not submit while it does not.
3. Deploy the website (privacy.html changes go live here) **with or before**
   the store submission — over-disclosing during the review window is fine,
   the reverse is not.
4. Submit the extension update; paste `docs/STORE_LISTING.md` into the store
   dashboard in the same sitting; confirm the privacy-practices declarations
   still match (data categories rarely change; triggers might).
5. After rollout: reload the unpacked extension on dev profiles, and run one
   live Tacoma-style cross-tab turn as a smoke check.

The browser-runtime regression suite enforces copy/runtime consistency (the
privacy-copy tripwire and the settled-rule prompt sentences); if it is green,
the release is internally consistent.
