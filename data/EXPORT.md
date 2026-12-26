# Tarneema library export

`library.json` in this folder is the full song library exported from the
Tarneema Muse Space (`worship-song-library`) for the standalone offline
PWA (GitHub Pages: public view/install, Andrew-only edit via his GitHub
token, changes reach viewers when they are back online).

- Exported: 2026-12-27 00:11 AEDT (2026-12-26 13:11 UTC), by running the
  Space's `exportLibrary` action against the sandbox copy of the durable
  data. No song data or UI in the Space was changed for this export.
- File: `library.json`, 6,617,557 bytes pretty-printed (~441 KB gzipped),
  sha256 `976b0909e3117227f43ff9097d2ff74d39de725a2746d9a1b90585459bed8689`.

## Document shape

```json
{
  "version": 1,
  "updatedAt": "2026-12-26T12:56:47.407Z",
  "songs": [ /* full songs, ordered by id */ ],
  "playlists": [ /* normalised playlists */ ]
}
```

- `updatedAt` is the latest song/playlist change in the library, so a
  client can tell whether its offline copy is current.
- Each song: `id`, `title`, `normalizedTitle`, `artist`, `language`
  (`"ar"` RTL / `"en"` LTR), `originalKey`, `sourceFile`, `status`
  (`"ready"` / `"needs-review"`), `reviewReasons`,
  `reviewReasonsRecorded`, `edited`, `sections`, `createdAt`,
  `updatedAt`. Sections are `{label, lines}`; a line is a list of
  segments `{text, chords}` in logical (sung) order — render Arabic
  `dir="rtl"` so the first segment sits rightmost, chords above text.
- Each playlist: `id`, `name`, `createdAt`, `updatedAt`, and the ordered
  song references under both `songs` and `entries` (same list):
  `{songId, position, transposeOffset}`. No denormalised title/preview
  copies — resolve `songId` against `songs`.

## Counts

| | |
|---|---|
| Songs (total) | 1,184 (unique ids 1–1209, no duplicate normalised titles) |
| Ready | 844 |
| Needs-review | 340 (all 340 carry recorded `reviewReasons`) |
| Arabic / English | 1,180 / 4 |
| Manually edited (`edited: true`) | 3 — تسبيح للرب يعلى، من أنا لأصير، أفرح يسوع حررني |
| Sections | 3,214 |
| Lyric lines | 7,854 |
| Segments | 37,275 |
| Chords | 39,367 |
| Songs with no chords | 8 (lyrics only, as stored) |
| Playlists | 1 — "Sunday Night", 3 songs, all references resolve |

Playlist "Sunday Night" (id 1), in order, all `transposeOffset: 0`:
1. `381` من أنا لأصير (Em)
2. `1195` مثل ارتفاع السموات (Em)
3. `361` Fear Not For I Am With You (Em)

Top section labels: مقطع 1 ×632, مقطع 2 ×606, قرار ×594, (no label) ×518,
مقطع 3 ×385, مقطع 4 ×143, مقطع 5 ×41, جسر ×15.
Top original keys: Am ×369, Em ×261, G ×106, Dm ×90, C ×75, D ×62, F ×61, A ×43.

## Spot-checks

- **إلهنا عظيم إلهنا أمين** (id 45, Am, ready) — sections
  مقطع 1 / قرار / مقطع 2 / مقطع 3. مقطع 1 opens
  «إلهنا عظيم إلهنا أمين حافظ عهده سنين وسنين» with Am, G;
  قرار opens «يا إلهنا الصالح شكراً ليك مهما بنشكر مش هانوفيك»
  with Am, F, G.
- **بتسبيح الرب ينطق فمي** (id 289, Em, ready) — sections
  قرار / مقطع 1 / مقطع 2 / مقطع 3 / مقطع 4. قرار:
  «بتسبيح الرب ينطق فمي كل نسمة تبارك اسمه القدوس» with
  Em, C, Am7, B7; verses carry E, Am, D, G.

Both match the Space exactly (labels, lyrics, chord placement).

## Re-exporting later

Call the Space's `exportLibrary` action:

- No arguments (`{}`) returns the whole document above plus
  `totalSongs`, `offset`, `nextOffset` (null when complete).
- Or fetch full songs in stable id-ordered chunks, e.g.
  `{"offset": 0, "limit": 200}`, then follow `nextOffset` until null;
  `playlists` come complete in every chunk. Concatenate `songs` and
  drop the three pagination fields to get this file's shape.
