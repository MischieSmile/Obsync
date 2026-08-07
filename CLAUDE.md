# Obsync — passphrase-encrypted Git sync for Obsidian

## What this project is

An Obsidian community plugin that syncs a vault across devices through a Git remote
(e.g. a private GitHub repo), with every note **encrypted client-side before it ever
leaves the device**. The remote only ever sees ciphertext. No Obsidian Sync
subscription, no third-party sync service, works on desktop and mobile.

Encryption is **symmetric, passphrase-based** (OpenPGP password mode). There is
deliberately no keypair: one strong passphrase, typed on each device, is the entire
key-management story. This was an explicit design decision — simplicity and
recoverability over the write-only-device property that asymmetric would give.

## How it works (the pipeline)

1. **Startup / app resume**: prompt for passphrase (memory only, never persisted) →
   verify it by decrypting a known check blob (`.vault-check.gpg`) in the repo →
   pull → decrypt changed blobs into the vault → merge → push any local leftovers
   from a previous session.
2. **Steady state**: file watcher marks notes dirty → after an idle debounce
   (default 45 s, setting) or a safety-net interval (default 5 min, setting), run a
   sync cycle.
3. **Sync cycle** (single mutex — never two cycles at once):
   a. Diff the **plaintext hash index** to find actually-changed notes (ciphertext is
      non-deterministic, so NEVER re-encrypt unchanged files — it would make every
      file look modified to git on every cycle).
   b. Encrypt changed notes (OpenPGP symmetric, binary format, max S2K iteration
      count) into the **shadow repo** working tree.
   c. Fetch. Fast-forward if possible. If both sides changed → merge (below).
   d. Commit everything as ONE commit: `sync <ISO-time> (<n> changed, <m> deleted) [<device-name>]`.
   e. Push.
4. **Quit**: best-effort fast push in `onunload`. Must be safe to fail — the
   debounce + next-launch push of leftovers is the real guarantee.

## Merging (the hard part — read carefully)

Encrypted blobs are opaque to git; git-level merge is impossible. We merge at the
plaintext level using a **base snapshot**:

- Alongside the hash index, keep the last-synced plaintext of every note locally
  (`baseDir`, inside the plugin data dir). Local disk already holds the plaintext
  vault, so this leaks nothing new. Snapshots are **full plaintext**, and `baseDir`
  is a **disposable cache**: a missing or unreadable base is never an error. It
  degrades to the conflict-file path (keep local, write remote alongside) — never
  block a sync, never destroy a note. Losing the whole cache costs conflict files on
  the next divergent sync, nothing more.
- `readBase()` is async because of a possible v2: instead of storing plaintext, record
  the last-synced blob OID per note and reconstruct the base on demand by reading that
  blob from the shadow repo and decrypting it. That halves plaintext-at-rest and makes
  the cache self-healing, at the cost of a decrypt (~70 ms) per conflicted note. The
  async signature keeps that swap a drop-in. Do not build it now.
- On conflict (same note changed locally and remotely): decrypt the remote blob,
  then run a **diff3 three-way merge** (base, local, remote) with the `node-diff3`
  package.
- Clean merge → write merged result to vault AND shadow repo, update base + index.
- Genuine overlap → keep local version in place, write remote version next to it as
  `<name> (conflict from <device> <date>).md`, show a Notice. NEVER inject
  `<<<<<<<` markers into notes. NEVER silently drop either side.
- Repo history: always converge to a single new commit (content-level resolution;
  we do not preserve git merge topology).
- Deletions propagate as git deletions. If the `trashOnRemoteDelete` setting is on
  (default ON), a remote deletion moves the local file to Obsidian's `.trash`
  instead of hard-deleting. Sync bugs must never be able to destroy notes.

## Repo layout & filenames

- The git working tree is a **shadow directory** (`.obsidian/plugins/obsync/repo/`
  via the vault adapter), NOT the vault itself. Vault = plaintext, shadow = ciphertext.
- Filenames are **plaintext, mirrored 1:1** with a `.gpg` suffix:
  `Notes/Ideas.md` ↔ `Notes/Ideas.md.gpg`. Metadata (titles, folder structure) is
  knowingly not hidden in v1 — document this in README. Filename encryption is a
  possible v2 behind a setting; do not build it now.
- `.obsidian/` is never synced. `excludedFolders` setting skips additional folders.
- `.vault-check.gpg` at repo root: a fixed known string (`obsync-check-v1`)
  encrypted with the passphrase. Created on first push; decrypted on every
  passphrase entry to distinguish "wrong passphrase" from "corrupted data" BEFORE
  touching the vault.

## Tech stack & constraints

- **TypeScript**, bundled to a single `main.js` with **esbuild** (config included).
  Standard Obsidian plugin structure: `manifest.json`, `main.js`, `styles.css`.
- **openpgp** (OpenPGP.js v5+): `encrypt({ passwords: [p], format: 'binary', config: { s2kIterationCountByte: 255 } })`.
  Pure JS — works on mobile.
- **isomorphic-git** for all git operations (clone/fetch/commit/push). No shelling
  out to a git binary — it doesn't exist on mobile. HTTP client:
  `isomorphic-git/http/web`. Auth via `onAuth` returning `{ username: token }`
  (GitHub fine-grained PAT, HTTPS remotes only).
- **node-diff3** for three-way merge.
- **Obsidian API only for file I/O**: implement an `fs`-shaped adapter
  (`src/fsAdapter.ts`) over `app.vault.adapter` (DataAdapter) so isomorphic-git
  works identically on desktop and mobile. NEVER import node `fs`/`path`/`child_process`.
- `manifest.json` has `isDesktopOnly: false`. Everything must run under Capacitor.
- **Known risk**: on mobile, fetch to github.com may hit CORS. Provide an optional
  `corsProxy` setting passed to isomorphic-git. Get desktop working first (M1).

## Security rules (non-negotiable)

- Passphrase lives in a private field in memory only. Never in `data.json`, never
  in logs, never in error messages. Optional auto-lock timer wipes it after N
  minutes idle → next sync re-prompts.
- Enforce passphrase strength at creation with **zxcvbn** (score ≥ 3), suggest
  diceware-style phrases. Be strict: the passphrase IS the security model.
- Wrong passphrase on pull must throw, be caught, and re-prompt — never write
  failed/partial decryption output into the vault.
- Passphrase rotation = decrypt all, re-encrypt all, squash to one commit,
  force-push, with a progress bar. Explicit settings action, clearly warned.

## Module map (skeletons exist in src/ — implement them, keep the interfaces)

- `main.ts` — plugin lifecycle, commands, passphrase modal, scheduler wiring.
- `settings.ts` — settings type + defaults + settings tab UI.
- `crypto.ts` — encrypt/decrypt + PassphraseSession + check-blob verify.
- `git.ts` — thin isomorphic-git wrapper bound to the fs adapter + shadow dir.
- `syncEngine.ts` — mutex, debounce/interval scheduling, the sync cycle itself.
- `hashIndex.ts` — plaintext SHA-256 index + base snapshot store (persisted in
  plugin data dir as JSON + files).
- `merge.ts` — diff3 wrapper + conflict-file writer.
- `fsAdapter.ts` — DataAdapter → isomorphic-git fs interface.

## Settings surface

repo URL • auth token • device name • debounce seconds (45) • interval minutes (5) •
excluded folders • trash-on-remote-delete (on) • auto-lock minutes (0 = off) •
cors proxy (blank) • actions: Sync now, Change passphrase, Compact history
(squash all history to one commit + force-push, manual only, confirm dialog).

## Commands (command palette)

`Obsync: Sync now` • `Obsync: Lock (forget passphrase)` • `Obsync: Compact history`

## Milestones — build in this order

1. **M1 Desktop happy path**: passphrase modal + check blob, encrypt/decrypt,
   hash index, shadow repo, clone/pull/commit/push, pull-on-start, debounce,
   Sync-now command. Two desktop vaults syncing through a test repo.
2. **M2 Merge**: base snapshots, diff3, conflict files, deletion handling, trash.
3. **M3 Mobile**: fs adapter edge cases, resume-triggered sync, CORS proxy setting.
4. **M4 Polish**: auto-lock, passphrase rotation, compact history, README.

## Testing notes

Unit-test `hashIndex`, `merge`, and `crypto` round-trips with vitest (pure logic,
no Obsidian). For integration, use two local checkouts + a bare repo
(`git init --bare /tmp/test-remote.git`) as the remote — isomorphic-git can push
to it over the fs adapter in tests. Simulate: concurrent edits to the same note,
edit-vs-delete, wrong passphrase, interrupted push.
