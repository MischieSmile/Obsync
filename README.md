# Obsync

Sync your Obsidian vault between devices through a private Git repository, with every
note encrypted on your device before it is uploaded.

No subscription, no third-party sync service, no account. You bring a private Git repo;
Obsync handles the rest.

> **Status: pre-release.** Desktop and Android are verified on real hardware. **iOS is
> not tested at all** — see [Platform status](#platform-status). There is no published
> release yet. Keep an independent backup of your vault.

## What the remote can and cannot see

This is the first thing to understand, because one part of it surprises people.

**It cannot read your notes.** Every note is encrypted on your device before it is
uploaded. The server stores ciphertext and nothing else can be recovered from it.

**It CAN see your filenames and folder structure.** `Journal/Therapy/2026-08-07.md` is
stored as exactly that path with a `.gpg` suffix. The *contents* are encrypted; the
*name* is not. Anyone who can read the repository — GitHub staff, anyone you
accidentally make it public to, anyone who steals the token — can see your file and
folder names, their approximate sizes, and when each one changed.

This is a deliberate v1 design decision, not an oversight. Encrypting filenames is
under consideration for a later version.

**Obsync checks whether your repository is public**, and warns before it uploads
anything if it is — because in a public repo those filenames are readable by the entire
internet. You can accept and continue if that is genuinely what you want; the warning is
asked once per repository. If Obsync cannot tell (a self-hosted remote, no connection,
or a token scoped tightly enough that it cannot read repository settings) it stays quiet
and syncs normally rather than nagging or blocking.

**If a note's title is sensitive, rename it or keep it out of sync.** Give the file an
innocuous name, or put it in an [excluded folder](#settings).

## What it does

- **Syncs your whole vault, attachments included.** Everything except `.obsidian/` and
  any folders you exclude: notes, images, PDFs, audio, whatever else is in there. See
  [Attachments](#attachments).
- **Encrypts every note before it leaves the device.** Encryption and decryption happen
  locally; the passphrase never leaves your machine and is never written to disk.
- **Merges properly.** Two devices editing different parts of the same note merge
  cleanly. Genuinely overlapping edits keep both versions side by side — never a
  half-merged note, never conflict markers, never a silently dropped edit.
- **Syncs quietly.** Edits push after a short idle pause, with a periodic safety net,
  a sync on startup, and a best-effort push when the app goes to the background.
- **Recovers from interruptions.** Nothing is recorded as synced until it is safely
  pushed, so a crash or a dropped connection re-does the work rather than losing it.
- **Deletes carefully.** A note deleted on another device goes to your vault's `.trash`
  by default rather than disappearing.

## Installing

Obsync is **not in the Obsidian community plugin directory yet** (see [Platform
status](#platform-status) for why: iOS is untested, and the directory would offer it to
iOS users on day one). Until it is, install it as a beta through BRAT.

### Install with BRAT (recommended)

[BRAT](https://github.com/TfTHacker/obsidian42-brat) installs plugins straight from a
GitHub repository and keeps them updated.

1. In Obsidian, open **Settings → Community plugins**, turn off Restricted mode if it is
   on, then **Browse**, search for **BRAT**, and install and enable it.
2. Open the command palette and run **BRAT: Add a beta plugin for testing**.
3. Paste this repository's URL:
   ```
   https://github.com/MischieSmile/Obsync
   ```
4. Leave the version as **Latest** and confirm. BRAT downloads the release and enables
   Obsync for you.
5. Check **Settings → Community plugins** — Obsync should be listed and enabled.

BRAT will offer updates as new releases are published. To update everything it manages,
run **BRAT: Check for updates to all beta plugins**.

### Install manually

If you would rather not add BRAT:

1. Download `main.js`, `manifest.json` and `styles.css` from the
   [latest release](https://github.com/MischieSmile/Obsync/releases).
2. Create the folder `<your vault>/.obsidian/plugins/obsync/` and put all three files
   in it. Those three files are the entire plugin.
3. Restart Obsidian, then enable **Obsync** under **Settings → Community plugins**.

Manual installs do not auto-update; repeat the steps to upgrade.

### From the community directory

*Pending.* Once iOS has been tested and the beta has had real use, Obsync will be
submitted to the community directory and this will become the one-click path.

## Setup

You need three things: an empty private repository, an access token, and a passphrase.
Budget about ten minutes for the first device.

### 1. Create an empty private repository

On GitHub, create a new repository:

- **Visibility:** Private. Obsync will warn you before uploading to a public
  repository, because your note titles and folder names would be world-readable — see
  [What the remote can and cannot see](#what-the-remote-can-and-cannot-see).
- **Do NOT** tick "Add a README file". Leave "Add .gitignore" and "Choose a license" on
  None.

The repository must be **completely empty**. Any starter file creates a commit, and
Obsync expects to make the first one.

> Obsync does not create the repository for you. A one-click "Connect with GitHub" flow
> was specified and then deliberately dropped — see [Design decisions you may
> notice](#design-decisions-you-may-notice).

### 2. Create a fine-grained access token

Go to **GitHub → Settings → Developer settings → Personal access tokens → Fine-grained
tokens → Generate new token**, and set exactly this:

| Field | Value |
| --- | --- |
| **Repository access** | *Only select repositories* → the vault repo you just created |
| **Permissions → Repository → Contents** | **Read and write** |
| **Expiration** | The shortest period you can live with |

Metadata: Read is added automatically. **Nothing else is needed** — do not grant any
other permission, and do not choose "All repositories".

Copy the token now. GitHub will not show it again.

**What expiry looks like when it happens.** Syncing stops and Obsync tells you:

> Authentication failed. Your access token may have expired — generate a new one and
> paste it into Obsync settings.

Do exactly that. Nothing is lost, nothing needs re-encrypting, and no other device is
affected. This is why a short expiry is safe to choose.

### 3. Getting the token onto a phone

A fine-grained token is around 90 characters and typing it on a phone keyboard is
genuinely unpleasant. **Obsync has no QR pairing, no device pairing, and no
"Connect with GitHub" flow** to spare you that, and none is planned for v1.

The least painful route is a password manager that syncs across your devices: save the
token on the machine where you created it, then paste it on the phone. Any channel you
already trust for secrets works. Avoid anything you would not put a password through.

### 4. Configure Obsync

In Obsidian: **Settings → Community plugins → Obsync**.

- **Repository URL** — the HTTPS clone URL, e.g.
  `https://github.com/you/my-vault.git`. SSH URLs are not supported.
- **Access token** — paste the token from step 2.
- **Device name** — something you will recognise, like `laptop` or `phone`. It appears
  in commit messages and in conflict file names, so make it distinct per device.

Then click the Obsync ribbon icon, or run **Obsync: Sync now** from the command
palette. You will be asked to set a passphrase.

### 5. Choose a passphrase

**The passphrase is the security model.** There is no account and no password reset:
nobody can look your passphrase up or send it to you. Obsync requires a reasonable
strength score (zxcvbn score 3 of 4) and asks you to type it twice.

Use several unrelated words — the diceware style, e.g. `copper lantern drift marsh
ember`. That is far stronger than a short password with punctuation substitutions, and
far easier to type on a phone.

**Save the recovery key when Obsync offers it.** The moment your vault key is created,
Obsync asks whether you want one — say yes and store it in your password manager. It
unlocks the vault without the passphrase, so it is exactly as sensitive as the
passphrase, and it is the difference between a forgotten passphrase being a two-minute
annoyance and a serious problem. See [If you lose your
passphrase](#if-you-lose-your-passphrase).

If you decline, the offer does not nag you again — but you can still get the key at any
time from **Settings → Obsync → Recovery key → Show**.

### 6. Add your other devices

Install Obsync on the second device and enter **the same repository URL, token and
passphrase**. Then sync.

You do not have to do anything special to transfer the key. Obsync fetches before it
asks for a passphrase, so the encrypted key file is already present when you type it;
entering the same passphrase unlocks the existing vault rather than creating a second
one. The vault then downloads and decrypts.

## Daily use

- The **ribbon icon** syncs immediately. Right-click it for Sync now, Lock, and Copy
  debug log.
- The **status bar** shows the current state: `idle`, `syncing…`, `changes pending`,
  `locked`, or `sync failed`. Click it to sync.
- Otherwise Obsync syncs by itself: shortly after you stop typing, periodically as a
  safety net, on startup, and when the app goes to the background.

### Conflict files

If two devices edit different parts of a note, the edits merge and you will not notice.

If they genuinely overlap, Obsync keeps **your** version where it is and saves the
incoming one next to it:

```
Note.md                                    ← your version, untouched
Note (conflict from phone 2026-08-07).md   ← the other device's version
```

The name tells you **which device the other version came from** and when. Nothing is
overwritten and nothing is discarded. Open both, reconcile them by hand, and delete the
conflict file when you are done — it is an ordinary note and will sync like one.

### Attachments

Everything in the vault syncs, not just markdown — images, PDFs, audio, and anything
else — encrypted the same way. The only exclusions are `.obsidian/` and the folders you
list in settings.

**Binary files are never merged.** If the same image changes on two devices, Obsync does
not attempt to combine them: you get your version plus the other one alongside, exactly
as with a note conflict, and **both are byte-for-byte intact**. Merging is only ever
attempted on text.

**Size.** There is no size limit and no special handling. A 20 MB file adds well under a
second of encryption; cost scales linearly with size. Two things to be aware of before
you commit a large media library:

- Obsync keeps a local copy of every synced file to support merging, so **a vault of
  attachments uses roughly twice the disk space** on each device. This is local only —
  nothing extra is uploaded.
- Every device downloads everything. There is no selective sync; use an excluded folder
  if you want a large folder kept off other devices.

### Notes deleted on another device

By default these are moved to your vault's `.trash` rather than deleted outright, so a
mistake on one device is recoverable on another. Turn off **Trash notes deleted on
other devices** if you would rather they be removed properly.

### Excluded folders

An excluded folder is **untracked, never deleted**. Obsync stops looking at it in both
directions: local changes are not uploaded, and remote changes are not applied to it.

Excluding a folder that was already synced does **not** delete it from the remote or
from your other devices. Its files simply stop being tracked, and the sync state is
kept, so un-excluding it later resumes from where it left off.

### Auto-lock

Set **Auto-lock after (minutes)** to forget the vault key after a period with no
activity — no edits and no manual sync. Background syncing does not count as activity,
and while locked it is skipped silently rather than nagging you for a passphrase.

The cost is that unlocking re-runs the key derivation. On a phone that is **about one
second**, and up to two on the first unlock after launching the app. The default is 0,
meaning never lock.

### If you lose your passphrase

There are three paths, and which one you get depends entirely on whether you saved a
recovery key. This is why the setup step nags you about it.

**1. You have your recovery key → nothing is lost, takes a minute.**
Type the recovery key into the passphrase box instead of the passphrase; the field
accepts either. Obsync then offers to set a new passphrase — accept, and you are back to
normal. No note is re-encrypted and no other device notices anything except that it will
ask for the new passphrase next time.

**2. You still know the passphrase and just want to change it → Settings → Obsync →
Change passphrase.** Instant, and no note is touched.

**3. You have neither → Settings → Obsync → Reset encryption.** The last resort. It
re-encrypts *this device's* notes under a brand-new key and replaces the remote history.
Be clear about what survives:

| | Survives a reset? |
| --- | --- |
| Notes on the device you reset from | Yes |
| Notes on your other devices, including unsynced edits | Yes — they re-upload on next sync |
| Notes that exist **only** on the remote, encrypted, with no device holding a readable copy | **No. Permanently unreadable.** |

That last row is not a bug to be fixed: without the old passphrase or recovery key,
nothing anywhere can decrypt that content. Reset also invalidates the old passphrase and
the old recovery key immediately.

Your other devices will prompt for the new passphrase on their next sync, then re-upload
anything of their own that had not synced yet.

### Compact history

**Obsync: Compact history** replaces the entire history in the remote repository with a
single commit holding the current encrypted contents. Use it if the repository has
grown large, or to retire old ciphertext.

It asks for confirmation first, and it is worth reading, because two things follow:

- Every other device detects the rewrite on its next sync and re-downloads the vault.
  Nothing is lost — unsynced edits on those devices are pushed back on top — but that
  sync will be slow.
- **A deletion can come back.** If you deleted a note on another device and that device
  has not synced yet, the history that recorded the deletion is exactly what compacting
  destroys. The note reappears. Delete it again afterwards.

Sync your other devices first if any of them have unpushed changes.

## Settings

| Setting | What it does |
| --- | --- |
| Repository URL | HTTPS clone URL of your private repo |
| Access token | Fine-grained PAT with Contents: Read and write |
| Device name | Identifies this device in commits and conflict files |
| CORS proxy | Only for unusual self-hosted setups; leave blank |
| Default branch | Only used for a repo with no commits yet |
| Idle delay | Seconds of inactivity before syncing (default 45) |
| Safety interval | Sync at least this often, in minutes (default 5) |
| Excluded folders | Folders that are never synced, in either direction |
| Trash on remote delete | Send remotely-deleted notes to `.trash` (recommended) |
| Auto-lock | Forget the vault key after N idle minutes (0 = never) |
| Debug logging | Verbose diagnostics for bug reports |

`.obsidian/` is never synced, so your plugins and appearance settings stay per-device.

## Commands

| Command | What it does |
| --- | --- |
| Obsync: Sync now | Run a sync cycle immediately |
| Obsync: Lock (forget passphrase) | Forget the vault key; next sync asks again |
| Obsync: Compact history | Rewrite remote history to one commit (asks first) |
| Obsync: Copy debug log | Copy diagnostics to the clipboard |
| Obsync: Change passphrase | Re-lock the vault key under a new passphrase |
| Obsync: Show recovery key | Reveal the vault key for safekeeping |
| Obsync: Reset encryption | Last resort when passphrase and recovery key are both lost |

## The security model, in plain language

**One passphrase, chosen by you, protects everything.** It never leaves your device and
is never written to disk.

**How the encryption is arranged.** Obsync generates a random encryption key for your
vault and locks *that key* with your passphrase. Every note is encrypted with the vault
key. This is why syncing is fast: the expensive passphrase step happens once when you
unlock, not once per note.

**What someone who steals your access token can do.** They can read the encrypted
files, or delete them. **They cannot read your notes** — those are encrypted with the
vault key, which the token has nothing to do with. Keep a backup and scope the token to
one repository, and the damage is limited to something recoverable.

**Where your token is stored.** In the vault's plugin data
(`.obsidian/plugins/obsync/data.json`), in plain text. Any other plugin you install can
read it. That is how Obsidian stores plugin settings, and it is exactly why the setup
above tells you to scope the token to a single repository and use a short expiry.

**What changing your passphrase does and does not protect you from.** Re-wrapping the
vault key under a new passphrase does **not** protect your data if the old passphrase
and a copy of the repository were both compromised. Someone who once had both has
already unwrapped the vault key, and that key still decrypts every note — including
everything pushed afterwards. Changing the passphrase only shuts out someone who has
the passphrase but has *not* obtained a copy of the repository.

**Your recovery key is as sensitive as your passphrase.** It is not a second factor —
it is the vault key itself, written down. Anyone holding it can read everything without
knowing the passphrase. Store it where you would store the passphrase, and nowhere else.

**The operation that would revoke a leaked vault key is a rekey** — new key, every note
re-encrypted, old ciphertext force-pushed out of history.

> **Rekey does not exist yet** — see [Not yet built](#not-yet-built). Reset encryption
> is not a substitute: it also produces a new key, but it keeps only what *this device*
> can read, so it is a recovery tool rather than a compromise response.

## Platform status

| Platform | Status |
| --- | --- |
| Desktop (Windows/macOS/Linux) | Verified end to end with a two-vault acceptance run on Obsidian 1.13.4 / Windows 11 |
| Android | **Verified on real hardware** — Redmi Note 10 Pro, Android 16, Obsidian 1.13.4: first sync, merge, conflicts, history rewrite, key recovery |
| iOS | **Not tested.** No known blocker, but nobody has run it |

Verification means a real device syncing a real vault against a real GitHub repository,
with the results checked against the GitHub API rather than against Obsync's own
reporting. macOS and Linux are "desktop" — the desktop run was on Windows, and nothing
in Obsync is OS-specific there, but that is reasoning rather than a test.

Treat iOS as unsupported until someone has actually tried it.

## Self-hosted and non-GitHub remotes

Obsync speaks ordinary git over HTTPS, so any **smart-HTTP** git remote should work.
The token is sent as HTTP Basic auth, exactly as GitHub expects.

**Gitea and Forgejo are expected to work but have not been tested.** Nothing in Obsync
is GitHub-specific — that is precisely why a personal access token is the only
onboarding path — but "should work" is not "verified", and no one has run it.

SSH remotes are **not** supported; there is no SSH transport available in the plugin
environment.

The **CORS proxy** setting exists for exotic self-hosted setups whose endpoints cannot
be reached directly. It is not needed for GitHub on desktop or Android, both verified.
If you do use one, be aware that **ciphertext and repository metadata pass through that
proxy** — never plaintext, but it is a third party in the path.

## Troubleshooting

**"Authentication failed. Your access token may have expired" (401)**
Generate a new token and paste it into settings. Nothing is lost.

**"Write access to repository not granted." (403)**
Misleading message from GitHub — it usually means the token cannot see the repository
*at all*, not that it lacks write permission. Check that the repository is in the
token's **Repository access** list and that Contents is Read and write.

**"Repository not found" (404)**
Same underlying cause as the 403 in most cases: a private repository the token cannot
see reports "not found". Check the URL and the token's repository access list.

**Nothing syncs and there is no error**
Check the branch. Obsync uses whatever branch the server reports as the repository
default; the **Default branch** setting is only consulted for a repository with no
commits yet.

**"Wrong passphrase" on a device that used to work**
There are two causes, and they need opposite responses. Check the second before you
reach for **Reset encryption**, which is irreversible.

1. *The passphrase really did change.* The vault key is shared by every device, so
   changing the passphrase on one device makes every other device ask again. Use the new
   one. If you cannot remember it, use your recovery key, then set a new passphrase.
2. *The repository was replaced underneath the device.* Obsync identifies a vault by the
   `.vault-key.gpg` file **in the repository**, not by the URL. If that repository was
   deleted and recreated, or the URL now points somewhere else, your device is trying to
   unlock a **different vault** — and it will reject a completely correct passphrase,
   every time, with no way to tell the difference from the message alone.

   **How to recognise it:** open the repository on GitHub and look at the file list. If
   the note names are not yours, or the repository is nearly empty when your vault is
   not, this is case 2. Compare the number of `.gpg` files against the number of notes
   you expect.

   **What to do:** point Obsync back at the correct repository, or restore it. Do **not**
   run Reset encryption — with the wrong repository configured it would overwrite that
   repository with this device's copy of the vault.

**The first sync after the device has been idle fails, then works**
Some phones' DNS takes a moment to come back after idle. Obsync retries once
automatically; if that is not enough, the next scheduled sync picks it up.

## Reporting a problem

Turn on **Settings → Obsync → Debug logging**, reproduce the problem, then run
**Obsync: Copy debug log** and paste the result into your issue. The log records file
paths, byte counts and short hashes — **never note contents, your passphrase, or your
access token.**

## Not yet built

Known gaps, listed so you can judge whether `0.2.0` is enough for you. None of these is
a bug; they are things that do not exist yet.

- **iOS support** — untested, not unsupported-in-principle. Nobody has run it. Most
  likely to be tackled first, because it is what keeps Obsync out of the community
  directory.
- **Rekey vault** — a new vault key, every note re-encrypted, the old ciphertext
  force-pushed out of history. This is the **compromise response**, and it is the one
  real capability gap: Reset encryption looks similar but keeps only what one device can
  read, so it recovers rather than revokes. Deliberately absent rather than
  present-and-half-working.
- **Filename encryption** — note titles and folder names are currently plaintext in the
  repository; see [What the remote can and cannot see](#what-the-remote-can-and-cannot-see).
  Under consideration behind a setting, because turning it on changes what every other
  device has to understand.
- **Restore a note from history** — the repository holds every past version, but Obsync
  has no UI to browse or restore one. Today it is a manual `git` job against the
  encrypted repo. Compact history also discards those old versions by design.

Progress on these is not on a schedule. This is a pre-release; the priority is that what
does exist is correct.

## Design decisions you may notice

**There is no "Connect with GitHub" button.** It was specified and then deliberately
dropped. Any version of it — a classic OAuth app or a GitHub App — means registering an
app identity that the maintainer must keep alive for everyone: if that account is lost
or compromised, sign-in breaks for every user at once. A fine-grained token has no such
shared point of failure, works with any Git host, and lets you grant access to exactly
one repository. It costs a few more minutes of setup, once per device.

**Obsync does not create the repository for you** for the same reason: that convenience
requires the app identity above.

## Development

```bash
npm install
npm run dev      # watch + bundle to main.js
npm test         # unit and integration suites
npm run build    # typecheck + production bundle
```

Copy or symlink the folder into `<vault>/.obsidian/plugins/obsync/` and enable it under
Community plugins.

**WSL note.** `node_modules` cannot serve Windows and Linux at once: esbuild and vitest
ship native binaries, so installing from WSL and then building from PowerShell (or vice
versa) fails with "You installed esbuild for another platform". Pick one environment for
all npm commands. `main.js` is plain JavaScript and runs the same whichever produced it.

`scripts/live-remote-check.mjs` exercises the network boundary against a real private
repo — see [CLAUDE.md](CLAUDE.md) for what it covers.

Releasing: see [RELEASING.md](RELEASING.md).

## Design

[CLAUDE.md](CLAUDE.md) is the full design specification: the sync cycle, the merge
strategy, the encryption scheme and its rationale, and the constraints that shaped
them. Read it before changing anything — several decisions that look arbitrary are
load-bearing, and it records why.

## Licence

MIT. See [LICENSE](LICENSE).
