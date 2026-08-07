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

The passphrase does not encrypt notes directly. A random **256-bit master key** is
generated once per vault and encrypts every note; that master key is itself encrypted
under the passphrase and stored as `.vault-key.gpg` at repo root. This is **key
wrapping**, and it exists because the passphrase KDF is deliberately expensive:
derived per file it cost ~80 ms *each* (measured), so a 2,000-note vault took minutes
to encrypt and every rotation re-encrypted everything. Worse, the security was
illusory — an attacker only has to attack one file, so we paid N× the cost for 1× the
strength. Wrapping pays the KDF **once per unlock** (~130 ms) and encrypts notes with
the master key directly at ~0.1 ms each.

## How it works (the pipeline)

1. **Startup / app resume**: fetch FIRST, then prompt for passphrase (memory only,
   never persisted) → unwrap the master key from `.vault-key.gpg` → decrypt changed
   blobs into the vault → merge → push any local leftovers from a previous session.
   Fetch must precede the prompt: a device joining an existing vault has no key blob
   locally yet, and unlocking first would find none, fall into "create" mode, and
   mint a SECOND master key that no other device has.
2. **Steady state**: file watcher marks notes dirty → after an idle debounce
   (default 45 s, setting) or a safety-net interval (default 5 min, setting), run a
   sync cycle.
3. **Sync cycle** (single mutex — never two cycles at once):
   a. Diff the **plaintext hash index** to find actually-changed notes (ciphertext is
      non-deterministic, so NEVER re-encrypt unchanged files — it would make every
      file look modified to git on every cycle).
   b. Encrypt changed notes with the master key (binary format, no password packet)
      into the **shadow repo** working tree.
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
- `.vault-key.gpg` at repo root: the master key encrypted under the passphrase with
  Argon2id. Created on first push. **Unwrapping it IS the passphrase check** — there
  is no separate check blob. Failure to unwrap is the wrong-passphrase signal, and it
  happens BEFORE anything touches the vault. A blob that decrypts but isn't 32 bytes
  is corruption, not a bad passphrase, and must not trigger a re-prompt loop.
- Notes carry **no password packet** — they are encrypted to the master key as a
  session key. Holding the passphrase without the key blob decrypts nothing, which is
  what makes "Rekey vault" below a real containment action.

## Tech stack & constraints

- **TypeScript**, bundled to a single `main.js` with **esbuild** (config included).
  Standard Obsidian plugin structure: `manifest.json`, `main.js`, `styles.css`.
- **openpgp** (OpenPGP.js **v6+**; v5 is deprecated upstream and gets no security
  patches). Two distinct calls:
  - wrap the master key: `encrypt({ passwords: [p], format: 'binary', config: { s2kType: enums.s2k.argon2, s2kArgon2Params: ARGON2_PARAMS } })`
  - encrypt a note: `encrypt({ sessionKey: { data: masterKey, algorithm: 'aes256' }, format: 'binary' })`,
    decrypt with `sessionKeys`.
  **Argon2id parameters: `passes: 3, parallelism: 4, memoryExponent: 16` (64 MiB)** —
  RFC 9106's second recommended profile, also the OpenPGP.js default. Chosen with
  mobile in mind: OpenPGP.js allocates a fixed ~65 MB `WebAssembly.Memory` for Argon2
  regardless of this setting, so 32 MiB would halve the work factor while leaving peak
  memory unchanged. ~130 ms desktop, expect 0.4-0.7 s on phones — once per unlock.
  Changing these parameters is a format change: older builds cannot read the new blob.
  Pure JS with the Argon2 WASM embedded as base64 in the default browser build, so it
  works offline and under Obsidian's CSP. Do NOT switch to `openpgp/lightweight`,
  which lazy-loads that WASM over the network.
- **isomorphic-git** for all git operations (clone/fetch/commit/push). No shelling
  out to a git binary — it doesn't exist on mobile. **HTTP client: Obsidian's
  `requestUrl`, via `src/http.ts` — NOT `isomorphic-git/http/web`.** The web client
  uses browser `fetch`; Obsidian's renderer enforces CORS and GitHub's git endpoints
  send no CORS headers, so every request dies as `TypeError: Failed to fetch` before
  leaving the app. **This affects DESKTOP as much as mobile** — an earlier version of
  this file recorded it as a mobile-only risk, which was wrong and cost a failed
  acceptance run. requestUrl runs outside the renderer's CORS enforcement and exists on
  both platforms. `GitRepo` takes the client by injection so Node (tests and
  `scripts/live-remote-check.mjs`) can still use the web client, which is why the live
  remote check passed while the plugin could not connect at all.
  Note `throw: false` on every requestUrl call: it throws on 4xx by default, which
  would hide the 401 isomorphic-git retries with credentials and defeat
  `explainRemoteError`. Auth via `onAuth` returning `{ username: token }`
  (GitHub fine-grained PAT, HTTPS remotes only). **Verified against real GitHub**: all
  three plausible auth shapes work — `{username: token}`,
  `{username: 'x-access-token', password: token}` and
  `{username: token, password: 'x-oauth-basic'}` — so the shape above stays. The probe
  remains in `scripts/live-remote-check.mjs` for other hosts.
  A **403 "Write access to repository not granted." means no access at all**, not
  specifically missing write: GitHub returns it even for read (`git-upload-pack`) when
  the token cannot see the repo. The honest signal is REST `GET /repos/:owner/:name`
  returning 404. Do not send users chasing write permissions on a 403.
- **Never hardcode the branch.** It is resolved from the server's symbolic HEAD via
  `listServerRefs({ symrefs: true })` and cached per session. A repo whose default is
  `master` would otherwise sync into a branch nobody looks at. The `defaultBranch`
  setting is a fallback **only** for a repo with no commits, and a failed lookup is
  never cached, so a device that first ran offline still resolves the real name later.
  **Verified**: an empty GitHub repo advertises ZERO refs — no HEAD, no symref — so the
  fallback is genuinely load-bearing on first run and is not merely defensive. Once the
  repo has any commit, `HEAD -> refs/heads/main` is advertised and resolution takes over.
- **Fetching an empty GitHub repo does NOT throw.** Verified live: the server
  advertises no refs, `git.fetch` returns normally, and the tracking ref is simply left
  unresolved. An earlier heuristic that pattern-matched error messages for "empty" was
  therefore never reached, and has been deleted. The remaining catch decides
  structurally — it asks whether the server advertises any refs — so it still covers a
  host that does throw (Gitea/Forgejo are untested) without guessing from a string.
- **Map auth failures to advice, don't surface the raw message.** `explainRemoteError`
  turns 401/403/404 into what the user should actually do. Tokens expire (the README
  tells people to choose a short expiry), and both 403 and 404 mean "cannot see the
  repository" far more often than what they literally say.
- **node-diff3** for three-way merge.
- **Obsidian API only for file I/O**: implement an `fs`-shaped adapter
  (`src/fsAdapter.ts`) over `app.vault.adapter` (DataAdapter) so isomorphic-git
  works identically on desktop and mobile. NEVER import node `fs`/`path`/`child_process`.
- `manifest.json` has `isDesktopOnly: false`. Everything must run under Capacitor.
- The `corsProxy` setting is retained for exotic self-hosted remotes, but requestUrl
  removes the CORS problem on both platforms, so it should not be needed for GitHub.

## Security rules (non-negotiable)

- Passphrase lives in a private field in memory only. Never in `data.json`, never
  in logs, never in error messages. **Route every error that reaches a Notice, a
  console log or a pasteable script through `src/redact.ts`** — isomorphic-git builds
  request URLs containing the auth token and quotes them back in error messages, so an
  unredacted `e.message` leaks the PAT. Optional auto-lock timer wipes it after N
  minutes idle → next sync re-prompts.
- Enforce passphrase strength at creation with **zxcvbn** (score ≥ 3), suggest
  diceware-style phrases. Be strict: the passphrase IS the security model.
- Wrong passphrase on pull must throw, be caught, and re-prompt — never write
  failed/partial decryption output into the vault.
- **Two distinct rotation operations. Do not conflate them.**
  - **Change passphrase** (M4) — re-wrap the existing master key under a new
    passphrase and rewrite `.vault-key.gpg`. **O(1)**: one Argon2 run, one small blob,
    one commit. No note is touched and no note needs re-encrypting.
    **This does NOT protect data if the old passphrase and the repo were both
    compromised.** An attacker who once held both already unwrapped the master key,
    and that key still decrypts every note, including everything pushed afterwards.
    Changing the passphrase only closes off someone who has the passphrase but has
    *not* yet obtained a copy of the repo. Say this plainly in the UI — a user who
    believes otherwise will skip the operation they actually need.
  - **Rekey vault** (compromise response) — generate a NEW master key, decrypt every
    note with the old key, re-encrypt with the new one, write a new `.vault-key.gpg`,
    squash to a single commit and force-push, with a progress bar. **O(n)** and the
    only operation that revokes a leaked master key. Force-pushing a squash is what
    removes the old ciphertext from the remote's history — without it the old blobs
    remain readable with the old key. Every other device must re-enter the passphrase
    and will re-download everything. Explicit settings action, clearly warned,
    separate from Change passphrase.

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
- `redact.ts` — strip tokens and URL userinfo from anything user-visible.
- `log.ts` — opt-in diagnostics. **NEVER log note plaintext or key material**: paths,
  byte counts and short hash prefixes only. A debug log still leaves the device.

## Settings surface

repo URL • auth token • device name • debounce seconds (45) • interval minutes (5) •
excluded folders • trash-on-remote-delete (on) • auto-lock minutes (0 = off) •
cors proxy (blank) • default branch ("main", fallback for an empty repo only) •
debug logging (off) • actions: Copy debug log, Sync now, Lock, Change passphrase (re-wrap only, O(1)),
Rekey vault (new master key + re-encrypt everything, compromise response), Compact
history (squash all history to one commit + force-push, manual only, confirm dialog).

## Commands (command palette)

`Obsync: Sync now` • `Obsync: Lock (forget passphrase)` • `Obsync: Compact history` •
`Obsync: Copy debug log`

## Connect with GitHub (RELEASE GATE G2 — was a parked v2 TODO)

A one-click onboarding path to replace hand-made tokens. Promoted from parked
specification to a **release-blocking requirement**. The PAT flow stays primary and
always-available — this is layered on top, never a replacement.

**Flow**
1. **OAuth Device Flow.** The plugin shows a short user code and opens
   `github.com/login/device`; the user types the code there and the plugin polls the
   token endpoint until it is authorised. Device Flow is chosen because it needs
   **no client secret and no redirect server** — nothing an open-source desktop and
   mobile plugin can keep private anyway. Ship only the **public client ID**.
2. **Auto-create the vault repo.** One `POST /user/repos` with `private: true`, then
   fill in the repo URL setting automatically. The user never touches GitHub's UI.

**The downside, which must be stated honestly and prominently.** Classic OAuth
`repo` scope grants access to **ALL of the user's repositories, public and private** —
strictly broader than a fine-grained PAT scoped to a single repo. There is no
per-repository narrowing available in this flow. The consent screen must say this in
one plain sentence before the user authorises anything, and must link to the PAT
alternative for tighter scoping. Do not bury it, and do not phrase it as boilerplate:
a user choosing convenience should know exactly what they traded for it.

**Better-scoped variant to evaluate first: a GitHub App.** Per-repository install
permissions, Device Flow is supported, and non-expiring user tokens are possible. Two
costs: repo creation is awkward (an App acts through an installation, so creating a
repo and then having the App installed on it is a clumsy sequence), and users must
trust a registered app identity we control rather than a token they minted themselves.
Evaluate this before committing to classic OAuth.

**Mobile caveat.** GitHub's token endpoint may need the **M3 `corsProxy`** setting,
same as the git endpoints. Do not assume the browser-side POST works under Capacitor.

**Why PAT remains primary.** It is the only path that works with **Gitea, Forgejo and
any other self-hosted remote** — none of which have GitHub's device flow or our client
ID. It also lets a user grant exactly one repository. "Connect with GitHub" is an
onboarding convenience layered on top, never a replacement.

## Release policy

**There is no published release yet, and none ships until every gate below is met.**
The repository is public with full source and history; that is deliberate and separate
from releasing.

The existing `0.1.0` tag is a **historical marker only** — the first desktop build that
passed a real two-vault acceptance run. It is NOT a release target: no GitHub Release
is attached to it, and it must not be treated as installable. When the gates are met,
the first actual release gets its own version and tag.

Tag naming, when that happens: the tag must equal `manifest.json`'s `version` exactly,
with **no `v` prefix** — Obsidian's installer and BRAT both require this.

## Milestones

**Done**

1. **M1 Desktop happy path** — passphrase modal + wrapped master key, encrypt/decrypt,
   hash index, shadow repo, fetch/commit/push, sync-on-start, debounce, Sync-now.
   Verified by a two-vault acceptance run on real vaults.
2. **M2 Merge** — base snapshots, diff3, conflict files, deletion handling, trash.
   Implemented and covered by tests. Both conflict paths were exercised in the gate;
   the conflict-file **device label** fix landed afterwards and is still unconfirmed
   against a live conflict (see G3).

**Release gates — all three must be complete before the first release**

3. **G1 Mobile (M3)** — Android AND iOS, full feature parity with desktop, tested on
   real devices. In priority order:
   - **Verify the requestUrl HTTP client on device.** This is already BUILT
     (`src/http.ts`, wired in `main.ts`) — it had to be, because browser `fetch` is
     CORS-blocked inside Obsidian on desktop too. So the mobile question is no longer
     "investigate whether requestUrl works", it is "confirm the shipping client works
     under Capacitor". If it does, mobile needs no proxy at all.
   - Only if that fails on device: implement the `corsProxy` path, and warn plainly in
     the UI that **ciphertext transits the proxy** — the proxy sees encrypted blobs and
     repository metadata, never plaintext, but it is a third party in the path.
   - Resume-triggered sync: `visibilitychange` / app-lifecycle events, not quit
     semantics. Mobile apps are suspended, not closed, so `onunload` rarely fires.
   - Lazy-load zxcvbn's dictionaries. They dominate the ~1.9 MB bundle and are needed
     only when setting a passphrase.
   - Revisit the full-vault scan per cycle. It is what catches edits made while the
     plugin was not running, but it reads every file every cycle — acceptable on
     desktop, likely not on a phone.
   - fs adapter edge cases under Capacitor.
   - **Android first** (`chrome://inspect` gives us the debug log remotely), iOS after.
4. **G2 Connect with GitHub** — promoted from parked v2 spec to release-blocking. See
   the section above for the full specification. Build the scope-disclosure consent UI
   as specified: the honest sentence about repo-wide access, and a link to the PAT
   alternative. **Evaluate the GitHub App variant BEFORE the classic OAuth app**, per
   the scoping note there.
5. **G3 UI and test completeness** —
   - Ribbon and status-bar affordances polished.
   - Every setting verified to actually work. **Not exercised by the gate:** idle
     debounce, safety interval, excluded folders, trash-on-remote-delete.
   - **`autoLockMinutes` is in the settings UI with NO implementation** — a control
     that silently does nothing. Implement it or remove it; shipping it as-is is a lie
     to the user.
   - **`Obsync: Compact history` is a visible command that always throws.** Implement
     `squashAllHistory` or hide the command.
   - Conflict-file device label confirmed against a live two-device conflict.

**After the first release**

6. **Polish** — auto-lock (unless pulled into G3), Change passphrase (re-wrap, O(1)),
   Rekey vault, compact history (unless pulled into G3).

## Testing notes

Unit-test `hashIndex`, `merge`, and `crypto` round-trips with vitest (pure logic,
no Obsidian). Modules import Obsidian types with `import type` so nothing pulls the
real package in at runtime; the one runtime import (`settings.ts` needs the `Setting`
class) is served by `tests/obsidianStub.ts` via a vitest alias, because the `obsidian`
package ships type declarations with NO runtime entry point.

`tests/fakeAdapter.ts` is an in-memory DataAdapter that reproduces the three
behaviours the fs adapter papers over (stat resolves null, list returns full paths,
write does not create parents) plus fault injection. Real isomorphic-git runs against
it, so init/add/commit/diff/reset are covered for real rather than mocked.

**A bare repo on disk CANNOT stand in for a remote.** isomorphic-git speaks only
HTTP(S) — there is no `file://` transport — so `git init --bare` + push over the fs
adapter does not work, contrary to what this file used to say. Fetch and push need
either a real remote or a local **smart-HTTP** server (`git http-backend`, or
`npx git-http-server`). Everything up to the network boundary is covered offline by
stubbing only `fetchRemote`/`push` (see `tests/syncEngine.test.ts`), including
concurrent edits, edit-vs-delete, missing base snapshots and interrupted push.
Wrong passphrase is covered in `tests/crypto.test.ts`.

`scripts/live-remote-check.mjs` covers the network boundary against a real private
repo. It bundles `src/` with esbuild and drives the REAL `GitRepo` over a filesystem
DataAdapter, so the shipping fs adapter, branch resolution, commit and push paths are
what run. It probes the three auth shapes, prints the server's symref HEAD, and
exercises: empty-remote fetch (capturing the error shape `isEmptyRemote()` must
match), first push to a repo with no commits, a second device fetching, and
non-fast-forward rejection plus recovery. All output is redacted and safe to paste.

`--cleanup` resets the remote to an **empty tree**, not to "no commits": a git server
refuses to delete the branch its HEAD points at ("refusing to delete the current
branch"), so a repository can never be returned to truly-empty over the wire. The
scenarios therefore converge onto the remote before pushing, exactly as the sync cycle
does, which is what makes the script rerunnable. **The empty-repo path in step 3 can
only ever run once per repository** — to exercise it again, delete and recreate the repo.

Bundling notes, both learned the hard way: mark dependencies `packages: "external"`
(bundling CJS deps into ESM turns their internal `require()` into a throwing shim),
and emit the bundle INSIDE the project so Node can resolve those externals by walking
up to `node_modules`.

**This covers the network boundary only.** The M1 acceptance gate remains two real
Obsidian vaults syncing through a test repo.
