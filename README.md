# Obsync

Sync your Obsidian vault between devices through a private Git repository, with every
note encrypted on your device before it is uploaded.

No subscription, no third-party sync service. You bring a private Git repo; Obsync
handles the rest. The remote only ever stores ciphertext.

> **Status: pre-release, desktop only.** The core sync loop works on desktop and is
> covered by an automated test suite, but there is **no published release yet** — the
> first one ships when mobile support, one-click GitHub setup, and full UI testing are
> done. Install from source if you want to try it, and keep an independent backup of
> your vault.

## What it does

- **Encrypts every note before it leaves the device.** Encryption and decryption happen
  locally; the passphrase never leaves your machine.
- **Merges properly.** Two devices editing different parts of the same note merge
  cleanly. Genuinely overlapping edits keep both versions side by side — never a
  half-merged note, never conflict markers, never a silently dropped edit.
- **Syncs quietly.** Edits are pushed after a short idle pause, with a periodic safety
  net, plus a sync on startup and a best-effort push when you quit.
- **Recovers from interruptions.** Nothing is recorded as synced until it is safely
  pushed, so a crash or a dropped connection re-does the work rather than losing it.
- **Deletes carefully.** A note deleted on another device goes to your vault's `.trash`
  by default rather than disappearing.

## The security model, in plain language

**One passphrase, chosen by you, protects everything.** It never leaves your device and
is never written to disk. There is no account and no password reset — if you forget it,
nobody can recover your notes, including the authors of this plugin.

**How the encryption is arranged.** Obsync generates a random encryption key for your
vault, and locks *that key* with your passphrase. Every note is encrypted with the
vault key. This is why syncing is fast: the expensive passphrase step happens once when
you unlock, not once per note.

**What someone who steals your access token can do.** The token grants access to the
repository — they could read the encrypted files, or delete them. **They cannot read
your notes.** Notes are encrypted with the vault key, which the token has nothing to do
with. Keep a backup, scope the token to a single repository, and you have limited the
damage to something recoverable.

**What someone with your repository can still see.** Two things are *not* hidden:

- **Filenames and folder structure.** `Journal/2026-08-07.md` is visible as a path,
  along with its approximate size and when it changed. The *contents* are not.
- **Your activity pattern.** Commit timestamps show when you were writing.

If a note's *title* is sensitive, give the file an innocuous name, or keep it in an
excluded folder that is never synced. Encrypting filenames is under consideration for a
future version.

**Where your token is stored.** In the vault's plugin data
(`.obsidian/plugins/obsync/data.json`), in plain text. Any other plugin you install can
read it. This is a limitation of how Obsidian stores plugin settings, and it is the
reason the setup below asks you to scope the token to one repository.

## Setup

You need three things: an empty private repository, an access token, and a passphrase.
Budget about five minutes.

### 1. Create an empty private repository

On GitHub, create a new repository:

- **Visibility:** Private.
- **Do NOT** tick "Add a README file", and leave "Add .gitignore" and "Choose a
  license" set to None.

The repository must be completely empty. Any starter file creates a commit, and Obsync
expects to make the first one.

### 2. Create a fine-grained access token

Go to **Settings → Developer settings → Personal access tokens → Fine-grained tokens**
and generate a new token:

- **Repository access:** *Only select repositories* → pick the vault repository you
  just made. Do not grant access to all repositories.
- **Permissions → Repository permissions → Contents:** *Read and write*.
  (Metadata: Read is added automatically. Nothing else is needed.)
- **Expiration:** the shortest period you can live with. When it expires, syncing stops
  with a clear message and you paste in a new token — nothing is lost.

Copy the token now; GitHub will not show it again.

### 3. Configure Obsync

In Obsidian, go to **Settings → Obsync** and fill in:

- **Repository URL** — the HTTPS clone URL, e.g.
  `https://github.com/you/my-vault.git`. SSH URLs are not supported.
- **Access token** — paste the token from step 2.
- **Device name** — something you will recognise, like `laptop` or `phone`. It appears
  in commit messages and in conflict file names.

Then click the Obsync icon in the left ribbon, or run **Obsync: Sync now** from the
command palette. You will be asked to set a passphrase.

### 4. Choose a passphrase

The passphrase protects the key that encrypts your notes. Use several random words —
Obsync requires a reasonable strength score and asks you to type it twice.

**There is no recovery.** If you forget it, the synced notes cannot be decrypted by
anyone, including you.

### 5. Add your other devices

Install Obsync on the second device, enter **the same repository URL, token and
passphrase**, and sync. It will pull the vault down and decrypt it.

## Daily use

- The **ribbon icon** syncs immediately.
- The **status bar** shows when the last sync happened, and is clickable to sync. Check
  it before you close Obsidian if you want to be sure everything is pushed.
- Otherwise Obsync syncs by itself: shortly after you stop typing, periodically as a
  safety net, on startup, and on quit.

### When two devices edit the same note

If the edits touch different parts of the note, they are merged and you will not notice.

If they genuinely overlap, Obsync keeps **your** version where it is and saves the
incoming one alongside it as `Note (conflict from phone 2026-08-07).md`, then tells you.
Nothing is overwritten and nothing is discarded — open both and reconcile them yourself.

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
| Excluded folders | Folders that are never synced |
| Trash on remote delete | Send remotely-deleted notes to `.trash` (recommended) |
| Auto-lock | Forget the passphrase after N idle minutes (0 = never) |
| Debug logging | Verbose diagnostics for bug reports |

`.obsidian/` is never synced, so your plugins and appearance settings stay per-device.

## Troubleshooting

**"Write access to repository not granted." (403)**
Misleading message — it usually means the token cannot see the repository *at all*, not
that it lacks write permission. Check that the token's **Repository access** list
includes this repository, and that the URL is spelled exactly right.

**"Your access token may have expired"**
Generate a new token and paste it into settings. Nothing is lost.

**Nothing syncs and there is no error**
Check the branch. Obsync uses whatever branch the server reports as the repository
default; the **Default branch** setting is only consulted for a repository with no
commits yet.

**"Wrong passphrase" on a device that used to work**
The vault key is shared by every device. If you changed the passphrase elsewhere, use
the new one here too.

## Reporting a problem

Turn on **Settings → Obsync → Debug logging**, reproduce the problem, then run
**Obsync: Copy debug log** and paste the result into your issue. The log records file
paths, byte counts and short hashes — never note contents, your passphrase, or your
access token.

## Not yet built

Mobile (Android and iOS), one-click "Connect with GitHub" setup, auto-lock, changing
your passphrase, re-keying the vault, and compacting history are specified but not
finished — the first three are release blockers. Filename encryption is under
consideration. See [CLAUDE.md](CLAUDE.md) for the full milestone list.

## Development

```bash
npm install
npm run dev      # watch + bundle to main.js
npm test         # unit and integration suites
npm run build    # typecheck + production bundle
```

Copy or symlink the folder into `<vault>/.obsidian/plugins/obsync/` and enable it in
Obsidian → Community plugins.

**WSL note.** `node_modules` cannot serve Windows and Linux at once: esbuild and vitest
ship native binaries, so installing from WSL and then building from PowerShell (or vice
versa) fails with "You installed esbuild for another platform". Pick one environment for
all npm commands. `main.js` is plain JavaScript and runs the same whichever produced it.

`scripts/live-remote-check.mjs` exercises the network boundary against a real private
repo — see [CLAUDE.md](CLAUDE.md) for what it covers.

## Design

[CLAUDE.md](CLAUDE.md) is the full design specification: the sync cycle, the merge
strategy, the encryption scheme and its rationale, and the constraints that shaped
them. Read it before changing anything — several decisions that look arbitrary are
load-bearing, and it records why.

## Licence

See [LICENSE](LICENSE).
