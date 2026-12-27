# Tarneema ترنيمة

A standalone, offline-first PWA for worship-song chords and lyrics.
Plain HTML/CSS/JavaScript — no build step, no dependencies. Arabic songs
render right-to-left, English songs left-to-right, chords sit above the words.

## Files

| Path | What |
| --- | --- |
| `index.html` | App shell |
| `css/app.css` | All styling (dark/light themes) |
| `js/app.js` | Routing, library/song/playlist views, account UI, saving |
| `js/editor.js` | Role-gated editing (songs, sections, chords, playlists) |
| `js/stage.js` | Stage mode overlay (zoom, fit, wake lock) |
| `js/render.js` | Song rendering — chords above word segments |
| `js/search.js` | Title-first fuzzy search, Arabic normalisation, lyrics fallback |
| `js/music.js` | Chord/key parsing and transposition |
| `js/store.js` | localStorage prefs + IndexedDB library/queues |
| `js/account.js` | Supabase sign-in, session, role permissions |
| `js/library-ops.js` | Queued role operations + replay |
| `js/people.js` | Admin People / Activity screens |
| `js/playlist-sync.js` | Synced playlists (Supabase mirror, merge, offline replay) |
| `js/ui.js` | DOM helpers and modal dialogs |
| `sw.js` | Service worker (offline shell + data) |
| `manifest.webmanifest`, `icons/` | Installable PWA metadata and icons (`icons/icon.svg` is the source; PNGs are generated at deploy time, and kept locally for preview) |
| `.github/workflows/pages.yml` | GitHub Actions workflow that generates the PNG icons and deploys to Pages |
| `config.json` | Supabase project (public URL/key) + library repo coordinates |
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

**Playlists are not in this file.** Each person's playlists — songs,
order, notes between songs, and per-song playing keys (`transpose`,
semitones from the original key, wrapped to −6…+6) — live in the
device's IndexedDB/localStorage mirror and, when signed in, sync to
their Supabase account (see "Playlists" below); they are never
committed to GitHub. Any legacy `playlists` array left in
`library.json` (as in the example above) is ignored by the app and
left untouched.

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

## Editing (signed-in roles only)

Viewers and signed-out visitors see no edit controls. Editing requires
signing in (sidebar **Account**) with an account whose role allows it:
**Contributor** adds new songs (published directly), **Editor** also
edits existing songs and works the review queue, **Admin** (Andrew
only) also deletes, resolves duplicates, imports/restores, manages
roles in **People**, and can revert changes from **Activity**. There
is no per-device token unlock: the old GitHub-token admin was removed
once role editing was verified, and the app deletes any token older
versions stored on the device.

With an editing role you can: add/edit/delete songs (delete is
admin-only); tap a chord then tap a word to move it (or drag it);
add/edit/delete chords with the **+** above a word; edit lyric words;
add sections (مقطع 1–4، قرار، جسر، مقدمة، خاتمة or custom, with pasted
lines), rename/reorder/delete sections, add/delete lines; change the
original key (this transposes every chord — there is deliberately no
relabel-only option); tick off / edit review reasons or mark a song
ready; and (like every viewer, synced to your account when signed in)
create/rename/delete playlists, add/remove/reorder their songs and
notes, and set each song's playing key. Song edits are draft-only:
nothing is saved until **Done editing** — including a newly added
song, which joins the library only then.

**Done editing saves.** The change is queued as a single operation and
replayed to the `library-ops` Edge Function, which verifies the
sign-in, re-checks the role server-side, validates the song, applies
the operation to the latest `data/library.json` on GitHub with a
server-side secret, and audit-logs it. The header **Save** button /
save bar only appears while operations are waiting or a save failed,
with the reason and Retry/Discard. Edits made offline queue on the
device and replay automatically when the connection returns; if
Supabase is paused/unreachable, viewing is unaffected and editing
simply waits in the queue until it is back (signing in also waits —
a session whose profile can't be read gets no edit controls).

### Sync across devices

Song changes live in the one `data/library.json` in the repo —
lyrics, chords, original key, review status/reasons, added or deleted
songs — so they appear on every device: each device fetches the
latest `library.json` when online (the service worker refreshes it in
the background and swaps it in when it changes, unless that device has
unsaved edits open), and caches it for offline use. Sign in on each
device you want to edit from; signed-out devices are read-only
viewers but still receive every song update.

### Playlists

Playlists are **personal to each account** unless shared. Signed in,
they sync across that person's devices via Supabase (`playlists` /
`playlist_items`, row-level security): create, rename,
delete, add/remove/reorder songs, notes between songs, and each
song's playing key (including "Save key … to my playlist") all sync.
Guests keep local-only playlists exactly as before. The device copy
is the offline mirror — everything works with no reception, changes
made offline replay on reconnect, and the Playlists header / sidebar
Account section shows a quiet Synced / Syncing / Offline status;
a sync error shows its brief reason there too. A local playlist
stranded on another account's mapping by account switching (e.g. a
rename made on that copy) is recovered automatically: it re-maps to
the matching playlist the signed-in account owns, or re-homes to a
fresh owned copy, instead of failing every sync with an ownership
error. One playlist's push failure never blocks the others.

First sign-in uploads the device's existing playlists and merges
with the account's: an exact name+contents match is the same
playlist (never duplicated on a second device), a name clash with
different contents keeps both with a " (2)" suffix on the uploading
copy. Conflicts are last-write-wins per playlist; a delete beats a
concurrent edit and propagates by tombstone instead of resurrecting.
Share-link imports save to the account when signed in. Clearing the
browser's site data deletes that device's mirror (signed-in playlists
re-pull from the account). View preferences (theme, text/chord sizes,
chord colour, stage zoom, wake lock) remain per-device, intentionally.

**Shared playlists:** a signed-in owner taps "Share with people" on a
playlist and invites by email, choosing Can edit (default) or View
only per person. Existing users become members immediately; others
get a pending invite claimed automatically when they sign in with
that email. Editor changes (songs, order, keys, notes, rename) apply
to everyone, offline edits replay like personal sync, and concurrent
edits are last-write-wins per playlist. Viewers are read-only (UI and
RLS). Owner delete removes it for everyone; a member's Leave, or the
owner removing them, drops only that member. Requires running
`supabase/shared-playlists.sql` once in the Supabase SQL editor
(folded into `schema.sql` for fresh installs); before that, the app
falls back to personal sync only. **Only the owner can add/remove
people or change roles** (UI hides Share with people from members;
RLS/RPCs enforce it server-side; members can only leave).

**Instant updates (no close/reopen):** signed-in devices subscribe
to Supabase Realtime on the playlist tables, so shared-playlist
changes appear within moments; a 25s visible-app poll of
`library.json` + playlist sync covers song edits from other devices
and acts as the Realtime fallback, and the service worker checks
for new app versions every minute while visible (reload deferred
while editing or a dialog is open). Polling pauses when hidden or
offline, and library swaps preserve scroll position.

## Offline behaviour

- The service worker precaches the app shell and `data/library.json`, so the
  app reloads and works fully offline after the first online visit.
- The shell, navigations and `library.json`/`config.json` are
  network-first with the HTTP cache bypassed (`cache: 'no-store'`), so a
  returning viewer gets the current UI/library immediately when online
  and the cached copy offline. A changed `library.json` fetched in the
  background is swapped into open pages live (unless editing).
- A second copy of the library is kept in IndexedDB as a fallback if the
  service-worker cache is evicted; the offline operation queue and
  unsaved-edits snapshot also live in IndexedDB (the library is several
  MB, beyond localStorage quotas). Preferences (theme, sizes, chord
  colour, stage zoom, wake lock) live in localStorage.
- A discreet **Offline** indicator appears in the header when disconnected.
- Song edits made offline queue on the device (IndexedDB) and replay
  automatically when the connection returns, as long as the signed-in
  account's role allows them, then sync to other devices like any
  save. Unsaved edits also survive a reload. Playlist changes never
  queue or sync — they are already saved on the device.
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
and replay in order. This is the only save path: the former
per-device GitHub token unlock was removed after role editing was
verified working, and the app wipes any token it had stored.
