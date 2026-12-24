# Lingo OS on your Android phone

The phone runs the same app as the computer, packaged as an Android app with Capacitor. It keeps its own copy of your
data and works on its own; no server is involved anywhere. It can pair with **one** computer and sync with it over
your Wi-Fi (or anywhere with Tailscale), and the two can also swap changes through a sync file or a shared folder
when they can't reach each other ([SYNC.md](SYNC.md)). Whatever you do on either one (lookups, word statuses,
reading time, progress, texts you add) reaches the other at the next sync.

## 1. Let a phone connect

1. On the computer: Settings → **Phone** → tick **Let a phone sync over this Wi-Fi**.
2. The first time, Windows may ask whether Python may use the network. Allow it on **private networks** only.
3. Only the sync listener (port 8788) is reachable from the Wi-Fi. It answers paired phones only, and every request
   and reply is encrypted with a key that never leaves the QR code. The rest of the app stays bound to the computer.

## 2. Install the app

**The easy way: Obtainium (recommended).** It installs the app from GitHub releases and updates it whenever a new
release comes out.

1. Install [Obtainium](https://github.com/ImranR98/Obtainium) (from its releases page, or F-Droid).
2. In Obtainium: **Add app** → paste `https://github.com/proy9714/lingo-os` → **Add** → **Install**.
3. Android asks to allow installs from Obtainium the first time: allow it.

New versions then show up in Obtainium (it checks in the background, or pull down to refresh): tap **Update**.

**Or by hand:** open the [latest release](https://github.com/proy9714/lingo-os/releases/latest) on the phone,
download `lingo-os-vX.Y.Z.apk`, open it and allow the install. To update, install the newer APK over the old one;
your paired laptop and offline texts are kept.

Every release is signed with the same key. Android refuses an update signed with a different one, so only install
APKs from this repository's releases. The certificate's SHA-256 is listed in [RELEASING.md](RELEASING.md).

**Or build it yourself** (developers): needs Android Studio, or JDK 21 and the Android SDK.

```powershell
npm run phone
```

This builds the web app, copies it into `frontend/android`, and opens the project in Android Studio. Plug the phone
in with USB debugging on and press **Run**. A self-built app is signed with your own debug key, so uninstall it before
switching to the release APK (and the other way round).

## 3. Pair

1. On the computer: Settings → Phone → **Pair a phone**. A QR code appears (valid for ten minutes, works once).
2. On the phone: the app opens on **Connect to your Lingo OS**. Tap **Scan the code** (or paste its text) and connect.
   Both devices must be on the same Wi-Fi (or Tailscale on both).
3. Already paired with another computer? Open the sync screen (Settings → **More: sync files, shared folder**, or `/connect`), press
   **Disconnect**, then scan.

## 4. Use it

- **On its own, always**: the phone answers its own screens, paired or not, with the computer on or off. Suggested articles and YouTube videos (with their
  subtitles) open straight from the web, and you can add videos, articles, podcasts and languages. It also finds
  new videos and articles at your level by itself, on Wi-Fi or when you press **Find more now**, and searches YouTube,
  the news and Wikipedia. "No internet
  connection" shows only when the phone itself has none. It ranks its suggestions itself, by your level, taste, interests
  and history, as a computer does.
- **What a paired computer adds, while it's in reach**: transcripts for videos and episodes that have none,
  reading the text in manga pages, natural voices, the books on its own shelf, reports. All optional.
- **Save texts for offline**, for when you'll have no internet at all: on the phone, open the sync screen (Settings → **More: sync files, shared folder**, or `/connect`) and
  press **Save offline** next to books, articles or texts. A saved text carries its words, your word statuses and
  the dictionary entries it needs.
- **Away from home**: the Read shelf shows what you saved. Reading, lookups, word statuses, the timer and manual
  logs work; changes wait in an outbox and sync automatically when the computer is back in reach (or press
  **Sync now**). Each change is applied exactly once; if a word was changed on both devices, the later change wins.

### In your hand

- **Reading**: swipe a page sideways to turn it. Aa has the page colour (cream, grey or black), kept on this device.
- **Phrases**: hold a word and drag over the ones beside it, or add words with the + buttons in the lookup. A phrase
  is looked up as a whole, with its words' own meanings under it; saving it keeps it with its sentence. Lookups of
  phrases aren't counted.
- **Sharing in**: Lingo OS is in Android's share menu for links and texts (`ShareInPlugin.java`, `src/sync/share-in.ts`).
  It asks for the language before it adds anything.
- **Screen off**: podcasts keep playing (`PlaybackService.java`, a media-playback foreground service that ends ten minutes
  after you pause), with the lock screen's buttons, and the time counts. YouTube videos don't play in the background.
- **Where you were in a text**: the page syncs; the paragraph is remembered on each device only.

### Its own copy

The app keeps its own copy of your data on the phone ([SYNC.md](SYNC.md), "The phone's own copy"). After the first
full sync with the computer, your shelves, words, settings and time come from the phone itself, so they work
with no connection at all, and changes made on either side meet up at the next sync (each side's later change wins,
counts add up, reading progress never goes backwards). Texts and articles you add on the phone, and podcasts you
follow there, work with no computer too, and reach the computer at the next sync. AI and the tutor
use your own key, kept encrypted on the phone, or a paired computer's.

### On the phone alone

No computer yet? The app's first screen has **Use on this phone alone**. Choose a language from the catalogue and
use the app: the timer and manual logs, today's time against your goal, word statuses, your level, and texts you
add yourself: paste a text, add an article from a link, a book, a PDF or a manga volume, or follow a podcast. The phone splits
texts into words itself, so you can read them with every word coloured and look words up. Pair a computer later
(`/connect`) and both sets of data join up; the computer then installs the word splitter and dictionary for any
language you added on the phone.

### Without a connection

When the phone and the computer can't reach each other, they can still swap changes as a **sync file**. On the
phone, open the sync screen (`/connect`) → **Sync without a connection** → **Save a sync file**, and send it to the
computer with Quick Share, email or a chat; on the computer, Settings → Phone → **Sync without a connection** →
**Open a sync file**. Then the other way round. A passphrase (the same on both) encrypts the file. Opening a file
twice changes nothing. The computer's file also brings the phone its word lists and suggestions.

A **shared folder** does this for you: one that Syncthing, Google Drive or Dropbox keeps on both devices. On the
computer, Settings → Phone → **Sync without a connection** → **Shared folder**; on the phone, the same screen →
**Choose a folder…** (the same folder, and the same passphrase if you set one). The phone then syncs with it when you
open or leave the app and every few minutes, the computer every few minutes, and the two never need to be on at
the same time ([SYNC.md](SYNC.md), phase 6).

### Backups

The phone backs itself up every day (Settings → **Backups**: how often, how many to keep, which folder), by default
into **Documents/Lingo OS**, which stays if you uninstall the app. **Restore** puts the phone back exactly as it was
then; on a new or reset phone, the first screen has **Restore from a backup file…**. What you did on the computer
since comes back at the next sync ([SYNC.md](SYNC.md), "Backups").

## Away from home

Install [Tailscale](https://tailscale.com/) (free) on the computer and on the phone and sign in to the same account
on both: it puts them on one private network wherever they are. Lingo OS finds the laptop's Tailscale address by itself, and paired phones learn it on their next sync at home,
so the phone then reaches the laptop over mobile data too (still encrypted end to end). Settings → Phone → **Sync away
from home** shows it, and takes other addresses, such as the laptop's Tailscale name (`laptop.tail1234.ts.net`).

## The phone shows the wrong languages, or none of your progress

The phone shows the Lingo OS it's paired with. If it was paired with another copy (a test install, or another data
folder on the same laptop), it shows that copy's languages, and its saved copy of them when that copy isn't running.
On the phone, open the sync screen (Settings → **More: sync files, shared folder**, or `/connect`) and press **Disconnect**, then pair
again from **your** Lingo OS: Settings → Phone shows the data folder a phone will sync with, and warns when it's a
temporary test copy. A test copy can refuse phones altogether with `LINGO_PHONE_SYNC=off`.

## Limits for now

- Videos stream from YouTube or the computer; they can't be saved offline. Manga volumes can: **Save offline**
  stores their page images on the phone too (it takes a moment per page, while in reach).
- Speech recognition (the tutor's microphone, shadowing) uses Android's own recogniser; the
  first time, Android asks to allow the microphone.
- AI explanations and the tutor use the key you save on the phone (it never leaves it, except to the provider it's
  for). Without one, a paired computer's AI answers; its keys are never sent to the phone.
- Podcast episodes download while the app is open, and go on where they stopped the next time.
- The words on the phone's own screens ("Connect to your Lingo OS") arrive with the next app release; until then an
  installed app may still say "laptop" where it means whichever Lingo OS it pairs with.

## Remove a phone

On the computer it's paired with: Settings → Phone → **Remove**. It can no longer connect until paired again.
