# Tarneema ترنيمة

A standalone, offline-first PWA for worship-song chords and lyrics.
Plain HTML/CSS/JavaScript — no build step, no dependencies. Arabic songs
render right-to-left, English songs left-to-right, chords sit above the words.

## Files

| Path | What |
| --- | --- |
| `index.html` | App shell |
| `css/app.css` | All styling (dark/light themes) |
| `js/app.js` | Routing, library/song/playlist views, admin unlock, saving |
| `js/editor.js` | Admin editing (songs, sections, chords, playlists) |
| `js/stage.js` | Stage mode overlay (zoom, fit, wake lock) |
| `js/render.js` | Song rendering — chords above word segments |
| `js/search.js` | Title-first fuzzy search, Arabic normalisation, lyrics fallback |
| `js/music.js` | Chord/key parsing and transposition |
| `js/github.js` | Saving `library.json` via the GitHub Contents API |
| `js/store.js` | localStorage prefs/token + IndexedDB library/overlay/queue |
| `js/ui.js` | DOM helpers and modal dialogs |
| `sw.js` | Service worker (offline shell + data) |
| `manifest.webmanifest`, `icons/` | Installable PWA metadata and icons (`icons/icon.svg` is the source; PNGs are generated at deploy time, and kept locally for preview) |
| `.github/workflows/pages.yml` | GitHub Actions workflow that generates the PNG icons and deploys to Pages |
| `config.json` | GitHub repo the admin editor saves to (see below) |
| `data/library.json` | The song library (produced separately, not by this code) |

## Data format

`data/library.json`:

```json
{
  "version": 1,
  "updatedAt": "2026-12-27T00:00:00.000Z",
  "songs": [
    {
      "id": "song-…",
      "title": "صالح",
      "artist": "",
      "originalKey": "Am",
      "language": "ar",
      "status": "ready",
      "reviewReasons": [],
      "sections": [
        {
          "label": "مقطع 1",
          "lines": [
            [ { "text": "كلمة", "chords": ["Am"] }, { "text": "أخرى", "chords": [] } ]
          ]
        }
      ]
    }
  ],
  "playlists": [
    { "id": "playlist-…", "name": "Sunday", "items": [ { "songId": "song-…", "transpose": 2 } ] }
  ]
}
```

Each line is an array of word segments; a segment's `chords` render above its
`text`. `status` is `ready` or `needs-review` (with `reviewReasons` listed).
Unknown song fields (e.g. `sourceFile`) are preserved through a save
round-trip.

**Playlists are not in this file.** They are per-device only (see
"Playlists (this device only)" below): each viewer's playlists — songs,
order, notes between songs, and per-song playing keys (`transpose`,
semitones from the original key, wrapped to −6…+6) — live in that
device's IndexedDB/localStorage and are never committed to GitHub,
shared, or synced. Any legacy `playlists` array left in `library.json`
(as in the example above) is ignored by the app and left untouched.

## Deploy to GitHub Pages

1. Create a GitHub repository (e.g. `tarneema`) and push this folder's
   contents to the `main` branch, including `data/library.json` and
   `.github/workflows/pages.yml`. (The PNG icons don't need to be pushed —
   the workflow generates `icons/icon-192.png`, `icons/icon-512.png` and
   `icons/maskable-512.png` from `icons/icon.svg` into the deployed site;
   the PNGs in this folder are only for local preview.)
2. In the repo: **Settings → Pages → Build and deployment → Source:
   GitHub Actions**. (Not "Deploy from a branch" — the workflow does the
   deploying.)
3. The workflow runs on every push to `main` (and can be run manually from
   the **Actions** tab via **Run workflow**). Wait for it to finish, then
   open `https://<owner>.github.io/<repo>/`.
4. On a phone, use the browser's **Add to Home Screen / Install app** to
   install it. Open it once while online so the library caches for offline use.

Admin edits commit `data/library.json` to `main`, which triggers the same
workflow, so the published site (and everyone viewing it) picks up the
change automatically once the run finishes.

No local build step and no server config are needed; routing is hash-based
(`#/song/…`), so Pages' lack of rewrites doesn't matter. All asset paths are
relative, so it also works from a project subpath or a custom domain.

## Admin editing (Andrew only)

Viewers see no edit controls. Editing is unlocked per device with a GitHub
token, and saves commit `data/library.json` straight back to the repo.

1. Edit `config.json` in the repo and set your owner/repo, then commit:

   ```json
   {"owner": "YOUR_GITHUB_USERNAME", "repo": "tarneema", "branch": "main", "path": "data/library.json"}
   ```

2. Create a **fine-grained personal access token**:
   GitHub → Settings → Developer settings → Personal access tokens →
   Fine-grained tokens → Generate new token.
   - Repository access: **Only select repositories** → your `tarneema` repo.
   - Permissions → Repository permissions → **Contents: Read and write**.
     (Metadata: Read-only is added automatically; nothing else is needed.)
   - Set an expiry you're comfortable with; you'll need to paste a new token
     when it expires.
3. Open the app, tap **🔒 Admin**, paste the token. It is stored **only in
   that device's localStorage** and sent only to `api.github.com`.
   Tap **🔓 Lock** to remove it from the device.

With admin unlocked you can: add/edit/delete songs; tap a chord then tap a
word to move it (or drag it); add/edit/delete chords with the **+** above a
word; edit lyric words; add sections (مقطع 1–4، قرار، جسر، مقدمة، خاتمة or
custom, with pasted lines), rename/reorder/delete sections, add/delete lines;
change the original key (this transposes every chord — there is deliberately
no relabel-only option); tick off / edit review reasons or mark a song ready;
and (like every viewer, on this device only) create/rename/delete
playlists, add/remove/reorder their songs and notes, and set each song's
playing key. Song edits are draft-only: nothing is saved until **Done
editing** — including a newly added song, which joins the library only
then.

**Save** commits the whole `library.json` via the GitHub Contents API
(fetch current SHA → PUT base64 content; on a conflict it refetches the SHA
and retries once). You usually don't need to press it: a few seconds after
you stop editing, changes auto-commit (the header shows the status), and
edits made offline queue on the device and commit automatically when the
connection returns.

### Sync across your devices

Song changes you make as admin live in the one `data/library.json` in the
repo — lyrics, chords, original key, review status/reasons, added or
deleted songs — so they appear on every device: each device fetches the
latest `library.json` when online (the service worker refreshes it in
the background and swaps it in when it changes, unless that device has
unsaved edits open), and caches it for offline use. Unlock admin with
the token on each device you want to edit from; devices without the
token are read-only viewers but still receive every song update.

One caveat: if you edit songs on two devices at the same time, the later
save wins for the whole file (avoid simultaneous editing sessions).

### Playlists (this device only)

Playlists are **personal and per-device for everyone, admin included**.
They are stored only in the device's own IndexedDB/localStorage, work
offline, and are **not shared or synced** — a playlist created on your
phone does not appear on your iPad, and nobody else can see it. That
covers creating/renaming/deleting playlists, adding/removing/reordering
songs, notes between songs, and each song's playing key (including
"Save key … to my playlist" on the song page). Clearing the browser's
site data deletes that device's playlists. View preferences (theme,
text/chord sizes, chord colour, stage zoom, wake lock) are likewise
per-device, which is intentional.

### Local preview mode

While `config.json` still has empty `owner`/`repo`, admin unlock enters
**local preview**: edits autosave to an on-device overlay (IndexedDB — the library is
several MB, beyond localStorage quotas)
only, clearly labelled in the header, library and editor. Nothing is
published. Use **Admin → Discard local edits** to drop the overlay and see
the published library again. Once you fill in `config.json`, the overlay is
ignored (it is not merged into GitHub — re-apply any edits you want to keep,
or copy them over manually).

## Offline behaviour

- The service worker precaches the app shell and `data/library.json`, so the
  app reloads and works fully offline after the first online visit.
- The shell, navigations and `library.json`/`config.json` are
  network-first with the HTTP cache bypassed (`cache: 'no-store'`), so a
  returning viewer gets the current UI/library immediately when online
  and the cached copy offline. A changed `library.json` fetched in the
  background is swapped into open pages live (unless editing).
- A second copy of the library is kept in IndexedDB as a fallback if the
  service-worker cache is evicted; the local-preview overlay and offline
  save queue also live in IndexedDB (the library is several MB, beyond
  localStorage quotas). Preferences (theme, sizes, chord colour, stage
  zoom, wake lock) and the admin token live in localStorage.
- A discreet **Offline** indicator appears in the header when disconnected.
- Admin song edits made offline queue on the device (IndexedDB) and
  commit automatically when the connection returns, as long as admin is
  still unlocked on that device, then sync to your other devices like
  any save. Unsaved edits also survive a reload as a draft. Playlist
  changes never queue or sync — they are already saved on the device.
- After changing shell files (`index.html`, `css/`, `js/`), bump
  `CACHE_VERSION` in `sw.js` so devices drop the old cache promptly.
  (Data-only changes don't need this.)

## Stage mode

From a song (or a playlist note's **Open** page), **Full screen** opens
an in-app overlay in whatever orientation the device is already in — it
never forces fullscreen or locks rotation, so turning the device just
reflows it. Pinch, the slider, or −/+ zoom from 15% to 250%; **Fit**
scales the whole song onto one screen; tap the song to hide/show the
bars; the optional **Wake lock** toggle keeps the screen awake where
the browser supports it. In a playlist, Prev/Next (and arrow keys) move
between songs and notes without leaving full screen.

## Local development

Any static server works, e.g.:

```sh
cd tarneema-pwa
python3 -m http.server 8000
# open http://localhost:8000/
```

Note the service worker only registers on `http://localhost` or HTTPS.

## Accounts and role-based editing

Optional Supabase sign-in (sidebar Account) adds roles: **Viewer**
(view only), **Contributor** (add new songs, published directly),
**Editor** (add + edit + review queue), **Admin** (Andrew only:
delete, duplicates, import/restore, People role management, Activity
audit log with revert). Guests/viewers never see edit controls or
needs-review states.

Saves from signed-in helpers go as single operations to the
`library-ops` Edge Function (`supabase/functions/library-ops/index.ts`),
which verifies the JWT, reads the role from `profiles` server-side,
validates the song, applies the op to the latest `data/library.json`
on GitHub with a server-side `GITHUB_TOKEN` secret, retries commit
conflicts, rate-limits (contributor 20 adds/day, editor 100
edits/day), and audit-logs before/after. Offline ops queue on-device
and replay in order. The legacy per-device GitHub token unlock
(**🔒 Legacy admin**) remains as a transition fallback.
