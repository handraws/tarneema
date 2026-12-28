# Tarneema ترنيمة — Google Play listing & closed-testing package

Prepared 28 December 2026 for the closed-testing release. Character counts
include spaces and punctuation. Items marked **[CONFIRM]** need Andrew's
decision before submission.

---

## 1. Store listing

### App title (max 30 characters)

```
Tarneema ترنيمة – Chords
```

24 characters.

Alternatives if a different emphasis is preferred:

- `Tarneema ترنيمة` (15 characters) — cleanest, matches the installed app name
- `Tarneema – Worship Chords` (25 characters) — English-only, more searchable

### Short description (max 80 characters)

```
Arabic worship song chords & lyrics — transpose, playlists, works offline.
```

74 characters.

### Full description (max 4,000 characters)

```
Tarneema ترنيمة is a songbook for Arabic worship music: chords and lyrics for over 1,100 songs, ready on your phone or tablet — on stage, in rehearsal, or anywhere with no wifi or reception.

ترنيمة مكتبة ترانيم عربية: كلمات وأكوردات لأكثر من ١١٠٠ ترنيمة، تعمل دون اتصال بالإنترنت.

SEARCH AND FIND FAST
• Search by title or lyrics, in Arabic or English
• Arabic search understands spelling variations, so you don't need the exact hamza or diacritics
• Arabic songs render right-to-left with chords above the words, exactly as printed

PLAY IN ANY KEY
• Transpose any song up or down with one tap — chords update instantly
• See the original key at a glance and reset whenever you like
• Adjustable text size and a clean, distraction-free stage view for live playing

PLAYLISTS FOR EVERY SERVICE
• Build a playlist for Sunday, a prayer meeting, or practice
• Reorder songs, set the key for each one, and step through the set in order
• Signed-in playlists sync across your devices and update automatically

WORKS OFFLINE
• The full library is stored on your device — no connection needed in church halls, camps, or anywhere reception drops out
• Changes made offline sync when you're back online

FREE TO BROWSE, SIGN IN TO SYNC
• Browse and play as a guest — no account needed
• Sign in with a one-time code sent to your email (no password to remember) to sync playlists across devices
• Invited contributors and editors can add and correct songs so the library keeps growing

NO ADS, NO TRACKING
• Completely free, with no ads, no analytics, and no tracking
• Your email is used only for sign-in and syncing your playlists

Made for worship bands, singers, and musicians who lead Arabic worship — and anyone who wants the chords in front of them, in the right key, without a folder of paper sheets.

اعبدوا الربّ بفرح — كلمات وأكوردات الترانيم بين يديك، في أي مقام، وفي أي مكان.
```

### Category

- **Primary category (recommended): Music & Audio**
  Tarneema is a tool musicians use while playing; this is where chord/lyric
  apps sit and where band members will look.
- Alternative: Books & Reference (it is fundamentally a songbook), or
  Lifestyle. Music & Audio is the better fit for discovery.
- **Tags (suggested):** Music, Songbook, Lyrics, Chords, Worship, Arabic
  (pick up to 5 from Play's tag list; exact tag names are chosen in Play
  Console).
- **App or game:** App.
- **Free or paid:** Free. No in-app purchases. Contains ads: **No**.

### Contact details (Play Console)

- Developer name: Andrew Thomas **[CONFIRM — must match the Play developer
  account name]**
- Contact email: **[CONFIRM — same placeholder as the privacy policy;
  a monitored address is required and shown publicly]**
- Website: https://handraws.github.io/tarneema/
- Privacy policy URL: https://handraws.github.io/tarneema/privacy.html

---

## 2. Content rating questionnaire (IARC)

App category for the questionnaire: **Reference / Utility** (or "Music"
if offered). Expected outcome: Everyone (ESRB) / PEGI 3 / ACB G, subject to
IARC's assessment of the user-generated-content answers below.

| Question | Answer |
| --- | --- |
| Violence (realistic, cartoon, fantasy, blood, etc.) | No — none |
| Sexual content, nudity, sexual references | No — none |
| Profanity or crude humour | No — none |
| Alcohol, tobacco, or drug references/use | No — none |
| Gambling (real or simulated), contests, loot boxes | No — none |
| Horror / frightening content | No — none |
| **User-generated content** — can users create/share content visible to others? | **Yes** — invited contributors/editors can add and edit songs (titles, lyrics, chords) that other users can see. Playlists are private to each account. |
| Can users communicate with each other (chat, messages, comments)? | No — there is no messaging, commenting, or social feature |
| Can users share personal information with other users? | No |
| Does the app share the user's location with other users? | No — the app does not use location at all |
| Digital purchases / in-app purchases | No |
| Unrestricted internet access (in-app browser)? | No — the app only connects to its own sign-in/sync service |
| Is content moderated? | Yes — contribution is role-gated (guest / viewer / contributor / editor / admin); only invited accounts can publish, and the admin can edit or remove any song and manage roles |

Note for the questionnaire's free-text/summary fields, if asked: the app is
an Arabic Christian worship songbook. Lyrics are religious in nature but
contain no graphic, sexual, or violent content. **[CONFIRM: if IARC asks
about religious content explicitly, answer yes — worship lyrics.]**

---

## 3. Data safety form

Answers below reflect the app as built: guest browsing with no account;
optional sign-in by email one-time code via Supabase (hosted in Sydney,
Australia); signed-in playlists and song contributions/edits synced to
Supabase; sign-in codes sent via Gmail SMTP (Google); app hosted on
GitHub Pages. No ads, no analytics, no tracking SDKs, no location.

### Overview questions

| Question | Answer |
| --- | --- |
| Does your app collect or share any of the required user data types? | **Yes** (email address; user-generated content) |
| Is all user data encrypted in transit? | **Yes** (HTTPS/TLS to Supabase and for code delivery) |
| Do you provide a way for users to request that their data be deleted? | **Yes** — by email request; process described in the privacy policy |
| Account creation | Yes — email address + one-time code (no password). Account deletion request URL: https://handraws.github.io/tarneema/privacy.html#delete-account |
| Committed to the Play Families Policy? | No — app is not directed at children (see target audience) |
| Independent security review (MASA)? | No |

### Data types

**Personal info → Email address**

- Collected: **Yes**. Shared: **No** (processed by Supabase/Google only as
  service providers acting for the app, which Play does not count as
  "sharing").
- Processed ephemerally? No — stored while the account exists.
- Required or optional? **Optional** — the app is fully browsable as a
  guest; an email is only needed to sign in and sync.
- Purposes: **Account management** and **App functionality** (sign-in
  codes, playlist sync).

**App activity → Other user-generated content**
(playlists — song selections, order, chosen keys; songs and edits a
contributor/editor adds; basic account activity such as edit history used
for library moderation)

- Collected: **Yes**. Shared: **No** (same service-provider basis as above;
  contributed songs are visible to other app users by design, as the
  library is shared — declare this in the form's UGC context if prompted).
- Processed ephemerally? No — stored until deleted.
- Required or optional? **Optional** — only created if the user signs in
  and makes playlists or contributes songs.
- Purposes: **App functionality** (sync across devices, shared song
  library).

### Data types NOT collected

Explicitly answer **No** for all of: name, user IDs beyond the account
email, address, phone number, race/ethnicity, political or religious
beliefs (the app records no belief profile — it is simply a songbook),
sexual orientation, financial info, health/fitness, location (approximate
and precise), web browsing history, contacts, calendar, photos/videos,
audio, files/documents, SMS/call logs, app interactions/analytics, crash
logs, diagnostics, device or other IDs, advertising ID.

### Security practices summary (for the form's checkboxes)

- Data encrypted in transit: **Yes**
- Users can request data deletion: **Yes**
- Data collected is not sold, and is not used for advertising or tracking.

---

## 4. Target audience and content

- **Target age group: 18 and over** (adults). The app is made for worship
  band members and musicians; it is not designed for, or directed at,
  children.
- **Appeals to children?** No.
- **Designed for Families / Teacher Approved:** No — do not enrol.
- Because the target audience is adults only, the Families Policy
  requirements (including its ads and data rules for children) do not apply,
  and the app must not be marketed to children in the listing. The listing
  copy above is written for adult musicians.

---

## 5. Closed testing notes

### Track setup

- Track: **Closed testing** (not internal testing), so the 14-day
  requirement below counts.
- Personal developer accounts created after 13 November 2023 must run a
  closed test with **at least 12 testers opted in for 14 continuous days**
  before applying for production access. **[CONFIRM account type — if the
  Play account is an organisation account, this requirement may not apply.]**
- Recruit testers from the band first; add a few extra people as buffer so
  the count stays at or above 12 even if someone drops out.
- Testers opt in via the closed-test link from Play Console
  **[paste opt-in URL here once the track is live]**, then install from
  Google Play as normal.
- Keep the test running the full 14 days and respond to tester feedback in
  Play Console — Google asks about feedback received and changes made when
  you apply for production.

### What to tell testers

> Thanks for testing Tarneema ترنيمة. Please install it from the Play link
> and use it as you would at a service or rehearsal. In particular, try:
>
> 1. Searching for songs in Arabic and English
> 2. Transposing a song and changing text size / stage view
> 3. Building a playlist as a guest, then signing in with your email code
>    and checking the playlist appears on another device (if you have one)
> 4. Turning on aeroplane mode and confirming songs and playlists still work
> 5. (Contributors/editors) Adding or fixing a song
>
> Report anything broken, confusing, or slow — screenshots help. Note your
> phone model and Android version if something looks wrong.

### Release notes draft (max 500 characters, for the closed-test release)

```
First closed test of Tarneema ترنيمة: over 1,100 Arabic worship songs with chords and lyrics, one-tap transposing, playlists that sync across devices, and full offline use. Browse as a guest or sign in with an email code. Please test search, transpose, playlists, sign-in, and offline mode, and send feedback on anything that breaks.
```

### Known limitations to mention if testers ask

- Sign-in codes are sent from a Gmail address for now; check spam/junk if a
  code doesn't arrive within a minute.
- Guest playlists live only on that device until you sign in.
- Song contributions require an invited contributor/editor role; guests and
  viewers can't publish changes.

### Before production (checklist)

- [ ] Confirm public contact email and update listing + privacy policy
- [ ] Confirm developer account name/type and the 12-tester/14-day position
- [ ] Publish privacy.html so the policy URL above resolves
- [ ] Feature graphic (1024×500) and phone screenshots (min. 2) — not part
      of this package
- [ ] Apply for production access after 14 days of closed testing, with a
      summary of tester feedback and fixes made
