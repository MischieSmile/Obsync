# Obsync (work in progress)

Sync your Obsidian vault through a private Git repository, with every note encrypted
on your device before it is uploaded. The remote only ever stores ciphertext.

See CLAUDE.md for the full design spec.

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
  with an authentication error and you paste in a new token — nothing is lost.

Copy the token now; GitHub will not show it again.

### 3. Configure Obsync

In Obsidian, go to **Settings → Obsync** and fill in:

- **Repository URL** — the HTTPS clone URL, e.g.
  `https://github.com/you/my-vault.git`. SSH URLs are not supported.
- **Access token** — paste the token from step 2.
- **Device name** — something you will recognise, like `laptop` or `phone`. It appears
  in commit messages and in conflict file names.

Then run **Obsync: Sync now** from the command palette. You will be asked to set a
passphrase.

### 4. Choose a passphrase

The passphrase protects the key that encrypts your notes. Use several random words —
Obsync requires a reasonable strength score and asks you to type it twice.

**There is no recovery.** It is never stored or transmitted, and nobody can reset it.
If you forget it, the synced notes cannot be decrypted by anyone, including you.

### 5. Add your other devices

Install Obsync on the second device, enter **the same repository URL, token and
passphrase**, and sync. It will pull the vault down and decrypt it.

## Before you rely on it

- **Your access token is stored in plain text** in the vault's plugin data
  (`.obsidian/plugins/obsync/data.json`). Anyone who can read your vault folder — or
  any other plugin you install — can read the token, so treat it as sensitive and scope
  it to the single vault repository as described above. Your **notes** stay encrypted
  regardless: the token grants repository access, not the ability to read your notes.
- **Filenames and folder structure are not encrypted** in v1. Note *contents* are.
  Someone with access to the repository can see that you have
  `Journal/2026-08-07.md`, and how large it is, but not what it says. Keep sensitive
  information out of file names, or keep those notes in an excluded folder.
- **Back up your vault independently.** This is work-in-progress software.

## Reporting a problem

Turn on **Settings → Obsync → Debug logging**, reproduce the problem, then run
**Obsync: Copy debug log** from the command palette and paste the result into your
report. The log records file paths, byte counts and short hashes — never note
contents, your passphrase, or your access token.

## Troubleshooting

**"Write access to repository not granted." (403)**
This message is misleading — it usually means the token cannot see the repository *at
all*, not that it is missing write permission. Check that the token's **Repository
access** list actually includes this repository, and that the repository name in the
URL is spelled exactly right. A token that authenticates fine can still be scoped to
the wrong repositories.

**Nothing syncs and there is no error**
Check the branch. Obsync uses whatever branch the server reports as the repository
default; the **Default branch** setting is only consulted for a repository that has no
commits yet.

**"Wrong passphrase" on a device that used to work**
The vault key is shared by every device. If you changed the passphrase elsewhere, use
the new one here too.

## Dev quickstart
1. `npm install`
2. `npm run dev` (watches and bundles to main.js)
3. Symlink or copy this folder into `<vault>/.obsidian/plugins/obsync/`
   and enable it in Obsidian → Community plugins.
4. `npm test` runs the unit and integration suites.
   `scripts/live-remote-check.mjs` exercises a real remote — see CLAUDE.md.
