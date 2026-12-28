# Tarneema — Google Play closed testing package

Package name: **app.tarneema** · Host: handraws.github.io/tarneema (migrate to tarneema.app later — new AAB release, testers update automatically, accounts/playlists carry over).

## Ready in this folder
- `twa/` — Bubblewrap TWA Android project (generated, versionCode 2)
- `ci/build-aab.yml` — GitHub Actions workflow that builds the signed AAB (local VM build blocked by sandbox proxy; CI is the reproducible route)
- `private/upload-keystore.jks` + `private/KEYSTORE-SEALED-NOTE.txt` — **BACK UP IN 1PASSWORD NOW. Never commit/push these (public repo).**
- `assetlinks.json` — Digital Asset Links (upload-key fingerprint; see step 5)
- `listing.md` — store listing, content rating + data safety answers
- `privacy.html` — also at repo root, live at https://handraws.github.io/tarneema/privacy.html
- `screenshots/` (5 phone screenshots) + `feature-graphic.png` (1024×500)

## Andrew's steps, in order
1. **Back up keystore + password in 1Password** (private/ folder).
2. **Confirm contact email** in listing.md/privacy.html (placeholder must be replaced with a monitored address — it shows publicly on Play).
3. **Create Play developer account** — play.google.com/console, US$25 once, personal account.
4. **Add CI secrets** in GitHub repo handraws/tarneema → Settings → Secrets → Actions:
   - `TARNEEMA_KEYSTORE_BASE64` = base64 of upload-keystore.jks (Muse can prepare the value for pasting, or run `base64 -w0 upload-keystore.jks`)
   - `TARNEEMA_KEYSTORE_PASSWORD` = password from sealed note
   Then copy `ci/build-aab.yml` to `.github/workflows/build-aab.yml` (needs workflow permission — Andrew adds it, like pages.yml), run it, download `tarneema-aab` artifact.
5. **Digital Asset Links**: create repo `handraws.github.io` (user site) with `.well-known/assetlinks.json` = this folder's assetlinks.json. After first Play upload, Play App Signing gives a *different* signing fingerprint in Play Console → Setup → App integrity — add that fingerprint to assetlinks.json too (both fingerprints listed), or the app opens with a browser bar.
6. **Play Console**: Create app (Tarneema ترنيمة, free) → complete listing from listing.md, upload screenshots + feature graphic, privacy policy URL, content rating, data safety, target audience 18+.
7. **Closed testing track**: Testing → Closed testing → create track → upload AAB → add tester emails (band) → rollout. Testers accept via opt-in link, install from Play.
8. Keep it closed indefinitely — no public release required. (12 testers/14 days only matters if going public later.)

## Domain migration (after ABN/tarneema.app)
Update twa-manifest host/startUrl/icon URLs to tarneema.app, bump versionCode, rebuild AAB in CI, upload to closed track, move assetlinks.json to tarneema.app/.well-known/. Testers update via Play automatically.
