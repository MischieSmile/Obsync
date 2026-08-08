# Obsync — passphrase-encrypted Git sync for Obsidian

## Current status (2026-08-08)

**Version `0.2.0`, ready to tag as a BRAT pre-release.** Both release gates are closed;
what remains is the manual tag-and-release, listed in `RELEASING.md`.

| | |
|---|---|
| Suite | **325 tests**, 15 files (`npm test`); typecheck clean |
| Desktop | **Verified** — two-vault acceptance run, Obsidian 1.13.4 / Windows 11, 2026-08-07/08 |
| Android | **Verified** — M2101K6G / Android 16 / Obsidian 1.13.4, smoke test 2026-08-08 |
| iOS | **Never run.** The reason the release is BRAT-only rather than directory-listed |
| Gitea / Forgejo | Untested. Nothing is GitHub-specific, but that is reasoning, not a test |

**Where to look for what:**
- The two acceptance records are the **Desktop acceptance run** and the **Android smoke
  test** sections. They supersede the original M1/G1 gate text and carry the evidence.
- **Release gates G1 and G3 are closed**; **G2 (Connect with GitHub) was dropped**, not
  deferred — its reasoning and evaluation survive under "Connect with GitHub (PARKED)".
- The user-facing roadmap lives in **README → Not yet built** (iOS, Rekey vault,
  filename encryption, restore-from-history). Rekey is the one real capability gap: it
  is the only operation that revokes a leaked vault key.

**Parked deliberately, not forgotten:** Rekey vault, filename encryption, chunked
commit+push banking (see Phase 3), and `readBase()`'s blob-OID v2.

**Carrying into the first post-release session:** two defects found by the Android smoke
test were fixed the same day and are **test-covered but not device-verified** — the
held-push status truth and `decision=identical` recording the index. Both are visible in
the debug log and the status bar, so re-checking them is cheap.

**The standing lesson this file exists to enforce:** a green desktop build and a green
suite say nothing about whether the plugin can load on mobile, and neither says anything
about behaviour a fake adapter is more forgiving than reality about. Both cost a release
gate once each.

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

### Binary files and attachments

Vaults contain images, PDFs and audio, and the pipeline was designed and tested around
markdown. **Audited path by path on 2026-08-07** — the question at each layer being
"bytes in, identical bytes out, no UTF-8 decode anywhere in between":

| Path | Verdict | Evidence |
|---|---|---|
| `fsAdapter` read/write | byte-safe | `readBinary`/`writeBinary`; the Buffer-pool aliasing trap already handled |
| `ObsidianVaultIO` (real vault I/O) | byte-safe | `readBinary`/`writeBinary` with an explicit copy |
| `hashIndex` sha256 | byte-safe | hashes the raw `Uint8Array` |
| Base snapshots | byte-safe | stored via `writeBinary`, read via `readBaseBytes` |
| `crypto` | byte-safe | PNG / NUL / valid-UTF-8-binary / 20 MB all round-trip identical |
| Deletion, exclusion, trash, reclaim | byte-safe | path-based; comparisons are on bytes |
| **`merge` / `applyRemoteContent`** | **WAS BROKEN — fixed** | see below |

**The one real bug, and why it was worse than it sounds.** When a file had changed on
BOTH sides, the merge path decoded base/local/remote to strings, ran diff3, and
re-encoded the result. For anything that is not valid UTF-8 that round trip is lossy:
`0x89` becomes `EF BF BD`. And because diff3 splits on `0x0A` bytes, which occur
naturally in binary, it frequently reported a **clean merge**. Reproduced:
a PNG `89504e470a11fffe0a01020a20d8` was rewritten as
`efbfbd504e470a11efbfbdefbfbd0a01020a21efbfbd` — bytes matching **neither** side. Silent,
confident corruption, and the local original was gone.

**The fix is a discriminator in `src/binary.ts`, and the property it tests is not "is
this an image".** It is *"can this survive a UTF-8 decode/encode round trip unchanged"*,
because that is exactly what the merge path does to it. Anything that cannot goes
straight to the conflict-file path, which copies raw bytes and never re-encodes. In
order: an **extension hint** (short list, a hint only), a **NUL sniff** over the first
8 KB (git's own convention), then **UTF-8 validity**, which is decisive.

`applyRemoteContent` now reads the base as BYTES (`readBaseBytes`) rather than as a
decoded string, and skips diff3 if any of base/local/remote is binary, logging
`decision=conflict reason=binary`.

**Documented failure modes**, both accepted deliberately:
- A text file with a binary extension (a `.pdf` that is really text) gets a conflict
  file instead of a merge. Safe, mildly annoying.
- A binary file that is valid UTF-8, has no NULs, and has an unknown extension is
  treated as text and merged. Content sniffing cannot see this. It **cannot corrupt
  bytes** — valid UTF-8 round-trips exactly — so the worst case is a meaningless merge
  of a format we had no way to recognise. Refusing to merge anything would make ordinary
  notes worse to protect a case that barely occurs.

**Size behaviour, measured (20 MB payload):** encrypt 183 ms, decrypt 47 ms, sha256
27 ms, no heap blowup. Linear and unremarkable — **no size guard is needed for v1**.

**Ciphertext overhead is NOT flat**, which earlier revisions of this file and the desktop
acceptance run both stated as a flat 59 bytes. It steps with OpenPGP's packet-length
encoding (measured across sizes 2026-08-08):

| payload | overhead |
|---|---|
| 0 – 190 B | **51 bytes** |
| 191 B – 64 KiB | **53 bytes** |
| ≥ 64 KiB | **59 bytes** |

59 was the 20 MB measurement, so it is right only for the top band. Ordinary notes — the
overwhelmingly common case — carry **51**. Quote the band, not a single number.

Two things worth knowing anyway:
- **Base snapshots double disk usage for attachments.** Every synced file keeps a full
  plaintext copy under `baseDir`. Negligible for notes; material for a vault with
  gigabytes of media. It leaks nothing new (the vault is already plaintext on disk) but
  the space is real.
- A user's own `*.gpg` file in the vault is silently never synced — `isSyncable` rejects
  the ciphertext suffix. Vanishingly rare, but it is a real hole rather than a design.

**Status: test-covered, NOT yet device-verified.** Fixtures (real 1×1 PNG, NUL bytes,
valid-UTF-8-binary) round-trip at every layer, and the binary-conflict case is
mutation-tested — forcing binaries back through diff3 fails it. A real image synced
between two devices rides along with the desktop acceptance re-run and the next phone
session.

### Recovering from a REWRITTEN remote (compact history, and later rekey)

"Compact history" force-pushes a root commit, so every other device eventually fetches
a tip that shares no ancestry with anything it holds. That is not an error state; it is
a supported transition, and the recovery falls out of the design intent above — content
converges, git topology does not.

**Detection is structural, never string-matching** (same lesson as the empty-repo path).
Three cases must stay distinct, and they are separated by facts about the graph:
| situation | signal |
|---|---|
| empty remote | no `remoteOid` at all (zero refs); never reaches merge handling |
| ordinary divergence (someone pushed first) | a merge base EXISTS → converge-then-push |
| **history rewritten** | we have local commits AND `findMergeBase` returns **null** |
So the discriminator is `localHead !== null && base === null`. The `localHead !== null`
half matters: a fresh device also has no merge base, and that is a first sync, not a
rewrite.

**Recovery** is then the normal pipeline, unchanged: `diffTrees(null, remoteOid)` treats
the whole remote tree as incoming content, each note is reconciled against the vault via
the hash index and base snapshots (merge → merged; genuine overlap → conflict file), the
shadow repo resets onto the new tip, and anything still dirty is re-encrypted and pushed
on top as an ordinary commit. **The plaintext index and base snapshots are the source of
truth, not git ancestry** — which is exactly why losing the ancestry costs nothing.

**One extra step is required, and it is the part that is easy to miss.** After adopting
the rewritten history, any note the new remote tree does NOT contain is *stranded*: the
hash index still calls it synced, so staging skips it, yet the shadow tree holds no blob
for it — it silently stops syncing while still sitting in the vault. So on a detected
rewrite, index entries for notes absent from the new tree are dropped, which makes the
next staging pass re-encrypt and push them back.

**This can resurrect a note another device deleted just before compacting.** That is
deliberate. The history that proved the deletion is precisely what the squash destroyed,
so "deleted" and "never arrived" are indistinguishable. A resurrected note can be
deleted again; a silently dropped one is gone. Sync must never destroy notes.
**The compact confirm dialog says this out loud** (added 2026-08-07): the user is told
that a deletion made on a device which has not synced yet will be lost, that the note
will reappear, and to delete it again afterwards. Correct behaviour a user cannot
predict is still a bug.

## Mobile lifecycle and suspend safety

Android suspends the WebView when the screen goes off. Two behaviours were measured on
a real device (see G1), and both are handled here.

**Lifecycle events.** Obsidian's API exposes **no foreground/background/resume event**
— the only lifecycle hook it has is `workspace.on('quit')`, which is a desktop quit
signal. So `main.ts` drives this from DOM events, with no new dependency and no
Capacitor involvement: `visibilitychange` is the primary signal, plus feature-detected
Chromium Page Lifecycle `freeze`/`resume`, which fire on actual freeze/thaw.
- **On resume** → schedule through the existing debounce, never an immediate cycle.
  Flicking between apps must not fire a sync per switch, and the debounce is exactly
  that rule already.
- **On hide** → best-effort push, but ONLY when something is actually pending. Starting
  a cycle on every app switch would add hang exposure at the precise moment the WebView
  freezes. Safe to fail: the next-launch push of leftovers remains the real guarantee,
  and that path is confirmed working on device.

**Suspend safety: generation fencing (the load-bearing mechanism).** A JavaScript
promise cannot be killed, so "release the mutex when a cycle hangs" is only sound if
the hung cycle can be stopped from mutating anything afterwards — otherwise reclaiming
the mutex creates exactly the thing the mutex exists to prevent: two live cycles.
Each cycle captures a `generation`; `checkpoint()` before every mutating phase throws
`CycleAbandonedError` once that generation is superseded. Bumping the generation
therefore fences the in-flight cycle, and the mutex can be handed over immediately.
Two triggers use it: a **watchdog** (`CYCLE_WATCHDOG_MS`, 5 min) and **resume**, which
supersedes a cycle already stalled across the suspend rather than waiting out the
watchdog. `requestSync`'s `finally` is generation-guarded too, so a superseded cycle
settling late cannot clear the fresh cycle's mutex.

**Time waiting on the passphrase modal is excluded from the watchdog**
(`withWatchdogPaused`). That wait is unbounded by design; abandoning a cycle while the
user is typing would be a bug, not a safety net.

**A bounded network timeout is the first line of defence, not the guarantee.**
`src/http.ts` races each request against `DEFAULT_REQUEST_TIMEOUT_MS` (60 s).
**requestUrl exposes no abort** — no signal parameter, no handle — so this cannot
cancel the request; it only stops us waiting, and the result is discarded. Timers are
frozen during suspend, so it deliberately does not fire mid-suspend, only after resume.
It cannot be the guarantee because it covers only the network, not a hang in the fs
adapter or anywhere else — hence the watchdog above.

**Why not the alternatives.** A timeout alone leaves non-network hangs unbounded. A
watchdog alone is unsafe without fencing. "Let the stale cycle finish" cannot be relied
on, because a socket torn down during suspend may never settle at all.

**Invariants that survive an abandoned cycle** (tests in `tests/syncEngine.test.ts`
under "suspend safety"):
- **Never two cycles mutating at once.** The fenced cycle stops at its next checkpoint.
- **Never a stale "synced" claim.** The post-push index update is fenced too, so an
  abandoned cycle will NOT record notes as synced even if its push landed. The cost is
  a redundant re-encrypt and one extra commit of identical content next cycle, which
  converges. That is deliberate: a redundant push is cheap, whereas a stale index entry
  makes a note silently stop syncing until it is edited again.
- **Never destroys notes.** Vault writes during a pull are fenced per note, and the
  existing `hasChanged` guard still protects edited-here/deleted-there.
- **Base snapshots stay disposable**, exactly as documented below — a missing or stale
  one degrades to a conflict file, never to a lost note.

**The one honest residual:** an abandoned cycle may complete the single mutating
operation it is already awaiting before it reaches the next checkpoint. This cannot be
avoided without real preemption. It is recoverable by construction — such a write is
either remote content the next cycle re-reconciles from the vault, or a shadow-tree
write that the next cycle overwrites before committing.

**Forensics for the next occurrence.** `cycle.start` logs the local and remote-tracking
head short-OIDs (added 2026-08-07). During the livelock session a local commit existed
that the remote had never seen, and after the fact its origin could not be
reconstructed — the suspected but unproven source is exactly the residual below, a
superseded cycle finishing the `commitAll` it was already inside. With both heads
recorded at the start of every cycle, the next occurrence is attributable rather than a
mystery. OIDs are content hashes and safe to log; the redaction rules for tokens are
unchanged.

**Do not read "one operation" as "one small write".** Observed on device 2026-08-07:
the awaited operation was `commitAll`, which takes **~50 s on 300 files**, so an
abandoned cycle went on to produce a **full local commit 13 s AFTER being superseded** —
and did it twice in one run. The recovery story is unchanged and held: the commit was
never pushed (the checkpoint before push threw), and the next cycle's
`remote.converged onto=<remoteOid>` reset it away. But the residual can be tens of
seconds of CPU and a real commit object, not a stray byte, and on a phone that is
battery. Any future work here should shrink the operation, not just trust the fence.

### Device observations (2026-08-07, M2101K6G / Android 16)

- **`app.hide` lags screen-off by ~31 s.** The sleep keyevent landed at 15:53:54 but
  `app.hide` only fired at 15:54:25: the WebView is not hidden when the display turns
  off, but when the lock actually engages. **Consequence for auto-lock (G3):
  screen-off is NOT an observable event to this plugin.** Auto-lock must key off
  `app.hide` / `visibilitychange`, or off its own idle timer, and must not assume it
  learns about the screen promptly — on this device it would be ~30 s late.
- ~~**The watchdog is wall-clock-blind.**~~ **FIXED.** A cycle ran 337 s against the
  300 s watchdog and `why=watchdog` never fired; the rescue came from
  `why=stale-across-suspend`. The `setTimeout` freezes with the page, so the watchdog
  measured AWAKE time only. `ranForMs` was accurate (it uses `Date.now()`), but the
  timer that consults it never ran — so the "two independent mechanisms" claim above
  was not actually true on a frozen page.
  Now: the watchdog holds an **absolute deadline** (`watchdogDeadlineAt`) rather than a
  duration. When its timer fires it consults the clock, and if the deadline is still in
  the future it re-arms for exactly the remainder (logged as `watchdog.rearm`). This
  converges because the deadline is fixed, so each re-arm is strictly shorter.
  `onAppResume` independently repeats the same elapsed check on wake, so a frozen timer
  no longer delays reaping. The deadline is **re-based, not paused**, after a passphrase
  wait, which is what keeps that unbounded wait excluded.
- ~~**`app.resume` fires 2-3 times per foreground transition**~~ **FIXED at source.**
  (`visibilitychange` plus the Page Lifecycle `resume`.) It was harmless only because
  the debounce coalesced them and the `running` guard stopped repeat supersedes — two
  accidental absorbers, not a guarantee. `src/lifecycle.ts` `coalesce()` now collapses
  them on the leading edge (300 ms window), so **auto-lock (G3) will not inherit a
  silent 3× multiplier**. Hide and resume use separate coalescers, so a real
  hide-then-resume is never swallowed.
- ~~**First request after an idle gap can fail DNS.**~~ **MITIGATED.** Two
  `UnknownHostException github.com` failures in one session while the device shell
  resolved github.com fine (57 ms); device uses Private DNS (DoT). `src/http.ts` now
  retries **once** after 1 s.
  **Scoping decision:** the retry applies to requests that are **idempotent by
  construction — those with no body** (ref discovery, plain GETs), never to anything
  carrying a body (upload-pack negotiation, receive-pack push). The alternative
  considered was "first request of the cycle", which was rejected because it would make
  `http.ts` aware of cycle structure for no extra safety. Two properties fall out
  structurally rather than by filtering: a push can never be duplicated, and because
  `throw: false` means an HTTP status never throws, **4xx/auth failures can never reach
  the retry path at all**. A `RequestTimeoutError` is also excluded — retrying the
  already-slow path would double the window in which a cycle looks hung.
- **Methodology, for whoever repeats this: attaching CDP un-freezes a backgrounded
  page.** Reading the console while backgrounded silently ends the suspend you are
  trying to measure. Background → wait → foreground → *then* attach.

### Long-cycle livelock — found 2026-08-07, FIXED the same day

**Kept as the diagnosis, not as an open item.** The fix and its measurements are the
section immediately below; this half records what the failure looked like and why it was
mistaken for health, because that is the part a future reader needs.

Measured on a 303-file vault: a full cycle takes **85.8 s**, of which `commitAll` is
**50.8 s (59 %)**, scan+encrypt+write 11.8 s, push 8.0 s, and the post-push index and
base-snapshot write 13.8 s.

`staleResumeMs` is a flat **30 s**, so any app-switch after the 30 s mark supersedes the
cycle, and the debounce restarts it from **zero** 45 s later. Three ordinary
app-switches during an 86 s cycle produced **zero pushes**. Nothing is banked across a
supersession: no index entries, no vault progress, and the zombie's local commit is
reset away by the next cycle's convergence. Encryption is redone in full every attempt.

Extrapolated to a 2 000-note vault the first sync is minutes long, so **a new device
joining a large vault could fail to ever complete its initial sync under normal phone
usage**, while burning ~50 s of CPU per abandoned commit. It is starvation, not
corruption: left undisturbed the next cycle converges and pushes normally, verified.

**Root cause in one line: the 30 s threshold was tuned for hangs but fired on health.**
A healthy 86 s cycle looked identical to a wedged one under a flat age test, which is
exactly why three ordinary app-switches produced zero pushes.

### The fix — both halves, target met on device (2026-08-07)

**Measurement target: "a 300-note initial sync completes despite an app-switch every
~20 s." MET.** On the M2101K6G, a 300-note cycle survived **four** app-switches at cycle
ages ~15 s, 30 s, 46 s and 61 s with no supersession and no abandon, committed 300 notes
and pushed. Under the old rule every switch from 30 s onwards would have killed it.
Secondary target — healthy cycle time "meaningfully down from 86 s" — also met:
**110.9 s → 46.7 s** on the same fixture (the 110.9 s baseline was re-measured this
session with the instrumentation in place; the earlier 85.8 s figure was a slightly
smaller vault).

#### Phase 1: profile first — and the hypothesis was wrong

The prior note blamed `commitAll` as 59 % of the cycle but did not say *which part*. The
standing hypothesis was that staging walked the whole working tree when the hash index
already knew the changed set. **Measured on device, that was not where the time went:**

| phase | before | after |
|---|---|---|
| `statusMatrix` walk | 10,124 ms | 7,928 ms |
| **the `git.add` loop** | **72,063 ms** | **18,836 ms** |
| `git.commit` tree build | 476 ms | 216 ms |
| whole cycle | 110,885 ms | 46,520 ms |

**~240 ms per `git.add`, once per file.** Each call rewrote the entire `.git/index`
through the fs adapter, so staging was quadratic in vault size. Tree building — the part
that sounds expensive — was 0.4 %.

Two changes, both measured:
- **Batched, chunked adds.** `git.add` accepts `string[]`; staging now submits
  `STAGE_CHUNK` (64) paths per call plus a shared `cache` object so the index is parsed
  once. Chunked rather than one giant call *on purpose*, so the heartbeat below can beat
  between chunks — correctness of the liveness signal beats the last few percent.
- **Scoped staging.** `commitAll(message, changedPaths)` limits `statusMatrix` to the
  paths the hash index says can differ. This helps *steady state*, not the initial sync
  (where everything changed anyway): one-note cycle walk 3,707 ms → 1,929 ms.
  A scoped caller MUST include `.vault-key.gpg`, which is written through
  `vaultKeyStore` outside the note set — omitting it would leave a first sync with no
  key blob and other devices unable to unlock.

`cycle.commit` now logs `scanned/staged/walkMs/stageMs/commitMs` permanently, so the
next person profiling does not have to re-derive this.

#### Phase 2: progress-aware supersession (checkpoint-as-heartbeat)

`checkpoint()` now records `lastProgressAt`, and long opaque work beats through an
`onProgress` callback between staging chunks. **Both reapers changed from cycle AGE to
time-since-progress:**
- resume supersedes only after `CYCLE_STALL_MS` (45 s) with no progress;
- the watchdog re-arms while progress continues, so it is a liveness check rather than a
  deadline on total work — a legitimately long initial sync on a large vault can no
  longer trip it.

45 s only has to exceed the longest gap between beats in a HEALTHY cycle (~4 s between
staging chunks; the real ceiling is a slow network round trip), while staying far below
any real suspend — which is what keeps a frozen cycle reaping promptly on wake.
The fencing invariants are unchanged: never two live cycles, and a superseded cycle
stops mutating at its next checkpoint.

#### Phase 3: banking — considered, NOT built

Phases 1+2 met the target on their own, so chunked commit+push was not implemented.
That is a deliberate omission, not an oversight: partial commits would break the
one-commit-per-cycle shape this document specifies, and would need a documented
exception plus new failure modes (a half-pushed initial sync). Revisit only if a vault
large enough to reintroduce the problem appears — the lever would be chunked
commit+push during initial sync only.

Rejected alternatives, kept for the record: cooperative supersession (let the cycle
reach its next commit boundary) is subsumed by the heartbeat; making the threshold
adaptive to observed cycle duration is strictly worse, since it is a proxy for progress
rather than a measurement of it.

## Repo layout & filenames

- The git working tree is a **shadow directory** (`.obsidian/plugins/obsync/repo/`
  via the vault adapter), NOT the vault itself. Vault = plaintext, shadow = ciphertext.
- Filenames are **plaintext, mirrored 1:1** with a `.gpg` suffix:
  `Notes/Ideas.md` ↔ `Notes/Ideas.md.gpg`. Metadata (titles, folder structure) is
  knowingly not hidden in v1 — document this in README. Filename encryption is a
  possible v2 behind a setting; do not build it now.
  **Consequence, and it is now enforced:** in a PUBLIC repo that mirroring publishes
  every note title and folder name. `src/repoVisibility.ts` probes the repo's visibility
  and warns once per repo URL before publishing to it. It warns, never blocks — an
  encrypted vault in a public repo is a legitimate choice — and it **fails open** on any
  answer it cannot obtain, because a Contents-only token cannot read repo metadata and
  must keep syncing normally.
- `.obsidian/` is never synced. `excludedFolders` setting skips additional folders.
  **"Excluded" means UNTRACKED, never deleted — this is a hard rule, learned from a
  live data-loss bug (see G3).** An excluded path is invisible to sync in both
  directions: staging never writes it AND never stages a deletion for it, and
  `integrateRemote` applies neither remote edits nor remote deletions to it. Its hash
  index and base entries are FROZEN rather than dropped, so they act as the resync
  baseline if the folder is un-excluded later. Any future code that filters on
  `isSyncable` must ask whether "absent from the filtered set" could be mistaken for
  "deleted" — that mistake is exactly what shipped notes to `.trash` on other devices.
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
- **`buffer` MUST be bundled, and the `Buffer` global MUST be injected. Do not
  "tidy" either of these away.** Desktop Obsidian is Electron **with Node
  integration**, so Node's `Buffer` and a working `require()` both exist there. The
  Android WebView has **neither** — verified on device: `window.require`,
  `globalThis.Buffer`, `process` and `global` are all `undefined`. This bit twice on
  2026-08-07, and BOTH failures were invisible to desktop testing and to the entire
  159-test unit suite, because nothing exercised a real mobile runtime:
  1. `external: [...builtins]` left a bare `require("buffer")` in the bundle
     (isomorphic-git → sha.js → safe-buffer). The plugin **failed to load at all** on
     Android with `MODULE_NOT_FOUND: buffer`. Fix: depend on the `buffer` polyfill and
     filter `buffer` out of the externals list (+62 KB).
  2. isomorphic-git also uses `Buffer` as a **free global** in ~58 places, notably
     `calculateBasicAuthHeader()` — which runs on EVERY authenticated request. Sync
     died with `ReferenceError: Buffer is not defined` before the request was sent.
     Fix: `inject: ["scripts/buffer-shim.mjs"]`.
  `define: { global: "globalThis" }` is set for the same family of reasons. All
  `process.*` references in the bundle are already guarded (`typeof process !==
  "undefined"`), so `process` needs no shim — but re-check that if deps change.
  **The general lesson: a green desktop build and a green test suite say nothing about
  whether the plugin can even load on mobile.** Any new dependency that reaches for a
  Node builtin or global will fail on Android only. Grep the built bundle for bare
  `require("…")` (only `require("obsidian")` should remain) and for free `Buffer`/
  `process` references before shipping.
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
  unredacted `e.message` leaks the PAT.
- **Auto-lock (`autoLockMinutes`, 0 = off, default off). Implemented 2026-08-07;
  test-covered, NOT yet device-verified** — the device pass rides along with the next
  on-device session rather than getting its own.
  - **What is wiped.** `session.lock()` zeroes the master key in place and drops it.
    That IS the whole wipe: the passphrase is never retained anywhere (it is a local in
    `unlockLoop`), so "forget the passphrase" would have been cosmetic — the master key
    is what decrypts. Auto-lock, the `Obsync: Lock` command and the deferred wipe all
    go through this ONE path (`SyncEngine.lock()` → `applyLock`).
  - **Only USER activity re-bases the deadline**: a vault edit, a manual Sync now, or
    actually typing the passphrase. Two filters make that true, and both are
    mutation-tested because both are easy to regress:
    (1) a successful `ensureUnlocked` counts only when the session **was** locked —
    otherwise every scheduled cycle would re-base and the vault would never lock;
    (2) a watcher event counts only when **no cycle is running** — the engine writes to
    the vault itself while integrating remote changes, and those writes come back
    through the same watcher.
  - **Dual-check wall clock**, same discipline and same measured reason as the
    watchdog: an absolute deadline, a tick that re-arms for the remainder if it fires
    early (frozen WebView), and an independent elapsed check at the TOP of
    `onAppResume` — before any sync scheduling — so a phone that slept for hours comes
    back locked at the instant it wakes rather than whenever a frozen timer thaws.
  - **Never wiped out from under a running cycle.** If the deadline expires mid-cycle
    the wipe is deferred (`lockPending`) and applied when the cycle settles — completed,
    failed, or superseded; `abandonCycle` counts as settled.
  - **Hide never locks.** Backgrounding runs the existing best-effort push and merely
    lets the deadline keep counting, so a dirty note is not stranded by app-switching.
    Screen-off is deliberately NOT used as a signal (~31 s lag to `app.hide`, measured);
    no screen-state heuristics.
  - **Exactly three prompting triggers: manual Sync now, plugin load, app resume.**
    Every other reason (debounce, interval, background, quit) is silently skipped while
    locked — no modal, no Notice, no work. Editing continues normally and the dirty
    state syncs at the next unlock. The status bar shows "Obsync: locked" as the single
    quiet indication. Dismissing the modal stays locked and stays silent
    (`PassphraseCancelledError` is swallowed, not reported as a sync failure).
- Enforce passphrase strength at creation with **zxcvbn** (score ≥ 3), suggest
  diceware-style phrases. Be strict: the passphrase IS the security model.
- Wrong passphrase on pull must throw, be caught, and re-prompt — never write
  failed/partial decryption output into the vault.
- **FOUR distinct password-safety operations. Do not conflate them — the distinctions
  ARE the security model.** Three are built; Rekey remains post-release.

  | Operation | Requires | Cost | Protects against | Does NOT |
  |---|---|---|---|---|
  | **Change passphrase** | unlocked session (passphrase or recovery key) | O(1) — one Argon2, one small blob, one commit | someone who has the passphrase but NOT a copy of the repo | protect data if the old passphrase AND the repo were both compromised — that attacker already unwrapped the vault key, which still decrypts everything, including notes pushed afterwards |
  | **Recovery key** | unlocked session to create; nothing to use | O(1) | forgetting the passphrase | add a factor — it IS the vault key in plain form, so it is exactly as sensitive as the passphrase |
  | **Reset encryption** | nothing (works from LOCKED) | O(n) — re-encrypt local vault + force-push | losing both passphrase and recovery key | recover content that exists only as remote ciphertext; nothing on the device can read it |
  | **Rekey vault** *(post-release, NOT built)* | unlocked session | O(n) | a LEAKED vault key — the only operation that revokes one | anything, until it is built |

  - **Change passphrase.** Re-wraps the existing master key under a new passphrase and
    rewrites `.vault-key.gpg`. No note is touched. Other devices fail to unwrap the new
    blob on their next unlock and re-prompt; the prompt wording must NOT accuse the user
    of a typo, because the most likely cause is that their passphrase WAS right and was
    changed elsewhere. It says "does not match the current vault key — it may have been
    changed on another device", and offers the recovery key.
  - **Recovery key.** The 32-byte vault key rendered in Crockford base32 with a 2-byte
    SHA-256 checksum, grouped in fives behind an `OBSY1-` prefix. Crockford because it
    omits I/L/O/U and normalises the confusions people actually make; the checksum
    because without it a single mistyped character produces a different-but-plausible
    key whose failure surfaces later as "decryption failed", indistinguishable from a
    corrupted vault. Never persisted by the plugin — it is derived from the in-memory
    key on demand.
    **Validation problem, and the answer.** There is no check blob by design, and a raw
    key cannot "unwrap" anything, so a recovery key is validated by DECRYPTING an actual
    note blob from the shadow repo. **A vault with no synced blobs has nothing to test
    against**: the key is then accepted unvalidated and a mistake surfaces later as a
    decryption failure. Stated rather than hidden — the alternative is refusing a correct
    key because the first sync has not happened yet.
    **Offered at CREATION and retroactively.** The moment the vault key is minted the UI
    offers the export, because until it exists the passphrase is the only way in; that
    offer is consume-once, so declining it is final for the session and never nags.
    Settings -> Recovery key remains available forever.
    After a recovery-key unlock the UI OFFERS (never forces) Change passphrase. That
    pairing is the whole feature: the complete forgot-my-passphrase recovery, O(1), with
    no note touched.
  - **Reset encryption.** The last resort. Generates a new master key, re-encrypts every
    LOCAL note under it, and force-pushes a single root commit.
    **The stale-remote guard that Compact history enforces is deliberately bypassed
    here, and must be.** That guard stops a device overwriting remote commits it has not
    fetched — but this device cannot decrypt remote content at all, which is the
    situation it is recovering from. Enforcing it would make the feature useless in
    exactly the case it exists for. What makes the bypass acceptable: other devices hold
    their notes in PLAINTEXT locally, so on their next sync the rewrite-recovery and
    reclaim path (verified machinery) pushes back anything missing from the new tree.
    The only unrecoverable content is content that exists nowhere in plaintext — remote-
    only ciphertext no device can read. That is the security model working, not a bug,
    and the confirm dialog says so in those terms.
  - **Rekey vault** (compromise response, still post-release). Generate a NEW master key,
    decrypt every note with the old key, re-encrypt with the new one, write a new
    `.vault-key.gpg`, squash and force-push, with a progress bar. **The only operation
    that revokes a leaked master key**, because force-pushing a squash is what removes
    the old ciphertext from the remote's history. Distinct from Reset encryption: rekey
    needs the OLD key and preserves everything; reset needs nothing and keeps only what
    this device can read.
    Its squash half already exists as `GitRepo.squashAllHistory`, and Reset encryption is
    now a second caller — do not fork it.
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
debug logging (off) • actions: Copy debug log, Sync now, Lock, **Change passphrase** (re-wrap only, O(1)),
**Recovery key** (reveal the vault key for safekeeping), **Reset encryption** (new key +
re-encrypt this device's vault, force-push; works while LOCKED), **Compact history**
(squash all history to one commit + force-push, manual only, confirm dialog).
Rekey vault remains post-release and is deliberately absent rather than
present-and-broken — see the four-operation table in the security rules.

### Settings liveness — which take effect immediately, and how

**Swept 2026-08-08, after `autoLockMinutes` became the SECOND read-once defect.** The
rule this establishes: a setting is either read live at the point of use, or it is
applied explicitly by the settings save handler. **"Reload required" would be an
acceptable answer if it were stated in the UI; silently doing nothing is not**, and
twice now a control that looked wired did nothing until a restart.

| setting | applied | mechanism |
|---|---|---|
| Repository URL | live | the URL is passed into every fetch/push call, and `ensureCloned` re-registers the remote with `force: true`. **The resolved-branch cache is NOT read live** — the handler calls `resetBranchCache()`; see the bug below |
| Access token | live | `onAuth` is an arrow that reads `getSettings()` per request, so a token pasted mid-session works |
| Device name | live | read when each commit message and author is built |
| CORS proxy | live | spread into every network call |
| Default branch | live | a fallback only, and `branchName()` deliberately never caches a fallback, so it cannot go stale |
| Idle delay (debounce) | **applied** | `restartScheduler()`; a debounce already counting down adopts the new delay |
| Safety interval | **applied** | `restartScheduler()`; `0` genuinely disarms the timer |
| Excluded folders | live | `isSyncable()` reads the list per path |
| Trash on remote delete | live | read at each deletion |
| Auto-lock minutes | **applied** | `applyAutoLockSetting()`; arms on 0→N, re-bases on N→M, disarms on →0 |
| Debug logging | live | `DebugLog` holds `() => settings.debugLogging`, so it is consulted per event |

Nothing is reload-required. The three "applied" rows react only when their own field
changed, so editing the device name does not extend your auto-lock window or force a
branch re-probe. Tests: `tests/settings.test.ts`, which fires the real onChange
handlers — the stub's `Setting` records callbacks precisely so wiring can be tested,
since both bugs below were wiring rather than logic.

**The second bug the sweep found.** `resetBranchCache()` carried a doc comment naming
the case it exists for — "e.g. after the remote URL changes" — and had **zero callers**.
The branch is resolved from the server's symbolic HEAD and cached for the session, so
repointing Obsync at a different repository kept syncing under the *previous* repo's
default branch name until Obsidian restarted. Exactly the failure the never-hardcode-the
-branch rule was written to prevent, reintroduced through a stale cache.

**Known limitation, not staleness:** changing the repository URL does not rebuild the
shadow repo, which still holds the old remote's history and tree. Pointing at a genuinely
different vault is closer to a re-setup than a settings tweak; the branch cache is fixed
because it silently produces a wrong-but-working sync, whereas a mismatched shadow tree
surfaces immediately as a divergence the merge path handles.

## Commands (command palette)

`Obsync: Sync now` • `Obsync: Lock (forget passphrase)` • `Obsync: Compact history` •
`Obsync: Copy debug log` • `Obsync: Change passphrase` • `Obsync: Show recovery key` •
`Obsync: Reset encryption`

## Connect with GitHub (PARKED — NOT a v1 goal, dropped as a gate 2026-08-07)

> **Status: dropped from v1. The release is PAT-only.** This was briefly release gate
> G2; it is kept here as a specification and an evaluation record, not as work to do.
> Do not build it for v1. Do not reintroduce it as a gate without revisiting the
> reasoning below.
>
> **Why it was dropped — operational liability, not effort.** Every OAuth variant
> (classic OAuth app *or* GitHub App) requires **registering and maintaining an app
> identity under the maintainer's account**. That turns a local-first sync plugin into
> a piece of **login infrastructure**, with liabilities that do not expire:
> - If that account is compromised or abandoned, **login breaks for every user at
>   once** — a single point of failure the plugin otherwise does not have.
> - Any GitHub-side change to the flow becomes a **recurring support tax** on the
>   maintainer, on GitHub's schedule rather than the project's.
> - The fallback it would replace, the PAT, is **already the primary path**, already
>   works, and already works with **every** remote including Gitea and Forgejo.
>
> A convenience layer is not worth permanently owning an authentication dependency for
> all users. Dropping it costs onboarding polish; keeping it would cost ongoing
> operational responsibility.
>
> **If this is ever revisited: register the app under an ORGANISATION, not a personal
> account.** An org can survive a maintainer stepping away and can have more than one
> admin. A personal-account app identity cannot be handed over cleanly, which is
> precisely the failure mode above.
>
> **Consequence to honour:** PAT onboarding is now the ONLY path, so it must be
> excellent. See the documentation item under G3.

### Evaluation findings, worth keeping if this is revisited

The GitHub App variant beats classic OAuth **on paper** — this is what the evaluation
established before the decision was taken on other grounds:

- `POST /user/repos` **does work** with a GitHub App **user access token**, given the
  **Administration: read and write** repository permission. Auto-creating the vault
  repo is therefore not the blocker it was assumed to be.
- **Device flow is supported** for GitHub Apps, needing only the **public client ID** —
  no client secret, no redirect server.
- **Per-repository scoping** at install time, versus classic OAuth's `repo` scope which
  grants **all** repositories, public and private.
- **Non-expiring user tokens are possible** (by disabling "expire user authorization
  tokens" on the app).
- A blank repo created by the app is **reportedly auto-added** to the app's repository
  list; repos created from a **template are not**.

**Unresolved, and it matters:** whether repo creation works **before any installation
exists** — i.e. the bootstrap ordering. A spike (`scripts/spike-github-app.mjs`) was
specified to answer exactly this and **was never run**; no such script exists in the
tree. Anyone reviving this starts there, because the answer determines how many browser
round-trips onboarding really costs: one, or two with a manual install step wedged in
the middle.

### Original specification (retained for reference only)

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

**Better-scoped variant: a GitHub App.** Per-repository install permissions, Device
Flow is supported, and non-expiring user tokens are possible. Two costs: repo creation
is awkward (an App acts through an installation, so creating a repo and then having the
App installed on it is a clumsy sequence), and users must trust a registered app
identity we control rather than a token they minted themselves. *Superseded by the
evaluation findings above — the second cost is what ended up deciding this.*

**Mobile caveat.** ~~GitHub's token endpoint may need the `corsProxy` setting.~~
**Outdated.** G1 established on a real Android device that `requestUrl` reaches GitHub
directly with `corsProxy` blank and no CORS error, so a token-endpoint POST would very
likely need no proxy either. Untested, because the flow was never built.

**Why PAT remains primary.** It is the only path that works with **Gitea, Forgejo and
any other self-hosted remote** — none of which have GitHub's device flow or our client
ID. It also lets a user grant exactly one repository. "Connect with GitHub" is an
onboarding convenience layered on top, never a replacement.

## Gaps found while writing the README (2026-08-07)

Writing user-facing docs is a good way to find claims the code does not support. These
were found by checking every README sentence against the source, and are recorded rather
than written into existence. Mechanics live in `RELEASING.md`.

1. ~~**`Change passphrase` and `Rekey vault` do not exist.**~~ **Change passphrase is
   BUILT (2026-08-07)**, along with two operations that did not previously exist:
   **Recovery key** and **Reset encryption**. Together they close the
   forgot-my-passphrase hole the README had to admit to. **Rekey vault is still not
   built** and remains post-release — it is the only one of the four that revokes a
   leaked key, and it is deliberately absent rather than present-and-broken.
2. ~~**`Compact history` is a command but not a settings action.**~~ **Fixed** — it is
   now in the settings Actions section alongside the three new operations.
3. ~~**`0.1.0` is already tagged, so it cannot be the first release version.**~~
   **RESOLVED 2026-08-08: the first release is `0.2.0`**, and all three files were bumped
   together. `versions.json` deliberately no longer lists `0.1.0` — it maps a version to
   a minimum app version, and advertising one with no downloadable release points
   Obsidian at something that does not exist.
4. ~~**Desktop has had no full acceptance run since the bundle changed substantially.**~~
   **DISCHARGED 2026-08-08** by the two-vault run recorded under "Desktop acceptance
   run" below, which also validated the README on a fresh install. "No reason to think
   it broke" was not a test, and it was right not to trust it: the run found a
   data-loss bug that the 279-test suite structurally could not express.
5. **iOS remains entirely untested**, while `isDesktopOnly: false` means the community
   directory would offer the plugin to iOS users on day one. This is the concrete reason
   `RELEASING.md` recommends a BRAT beta before directory submission.

## Release policy

**Both gates are now met and `0.2.0` is ready to tag** — see Current status at the top.
The rule this section established stands for every future release: nothing ships until
the gates below are met. The repository is public with full source and history; that is
deliberate and separate from releasing.

The existing `0.1.0` tag is a **historical marker only** — the first desktop build that
passed a real two-vault acceptance run. It is NOT a release target: no GitHub Release
is attached to it, and it must not be treated as installable. When the gates are met,
the first actual release gets its own version and tag.

Tag naming, when that happens: the tag must equal `manifest.json`'s `version` exactly,
with **no `v` prefix** — Obsidian's installer and BRAT both require this.

**Decided 2026-08-08 — Path A, BRAT beta first, at version `0.2.0`.** The pre-release
status lives on the GitHub release's flag, not as a `-beta.N` suffix in the manifest:
that is what BRAT and the directory actually read, a suffix risks tooling that expects a
plain semver there, and it would force a second bump to `0.2.0` for nothing. Mechanics
and the current checklist state are in `RELEASING.md`.

~~**Remaining before the tag: an Android smoke test on the current bundle.**~~
**DISCHARGED 2026-08-08** — see "Android smoke test" below. All five paths that landed
after the last on-device session were exercised on hardware, plus Reset encryption,
which turned out to be unverified on Android for the same reason. Two defects were found
and fixed; both are test-covered but **not device-verified**, and ride on the first
post-release session.

## Milestones

**Done**

1. **M1 Desktop happy path** — passphrase modal + wrapped master key, encrypt/decrypt,
   hash index, shadow repo, fetch/commit/push, sync-on-start, debounce, Sync-now.
   **Re-verified 2026-08-08 by a full two-vault run on Obsidian 1.13.4 / Windows 11 —
   see "Desktop acceptance run", which supersedes the original M1 gate.**
2. **M2 Merge** — base snapshots, diff3, conflict files, deletion handling, trash.
   ~~the conflict-file **device label** ... is still unconfirmed against a live
   conflict~~ **CONFIRMED in BOTH directions on desktop 2026-08-08**, on top of the
   Android confirmation: `laptop-a` labelled B's conflict file, `laptop-b` labelled A's.
   The same run found and fixed a conflict-path bug that could destroy a local edit —
   see the acceptance-run section.

**Release gates — BOTH must be complete before the first release**

Change history: there were three gates. **G2 "Connect with GitHub" was dropped on
2026-08-07** (see the parked section above for the decision and the evaluation
findings). The remaining gates keep their original labels **G1** and **G3**, and the
gap in the numbering is deliberate: both labels are referenced throughout this file,
and renumbering G3 to G2 would silently reuse a label that meant something else.

3. **G1 Mobile (M3)** — Android AND iOS, full feature parity with desktop, tested on
   real devices. In priority order:
   - ~~**Verify the requestUrl HTTP client on device.**~~ **DONE on Android
     (2026-08-07).** Verified on a Xiaomi M2101K6G (Redmi Note 10 Pro, `sweet`),
     **Android 16 / SDK 36**, LineageOS BP4A.251205.006, Obsidian **1.13.4**, system
     WebView Chromium **149.0.7827.114**, against a real private GitHub repo.
     **Fetch, push and pull all complete over `requestUrl`** with the `corsProxy`
     setting BLANK and no CORS error at any point, so **no proxy is needed for GitHub
     on Android**. Confirmed end-to-end, not just "bytes moved": a second device
     decrypted the ciphertext the phone pushed, and the phone decrypted a note the
     second device pushed. Also confirmed on device: the zero-refs empty-repo path and
     the `defaultBranch` fallback; branch resolution reporting `branch=main` once a
     commit existed; `nothing-to-push` on an unchanged cycle; the device label in
     commit messages; and startup ordering (fetch DOES precede the passphrase prompt,
     and a second device correctly enters unlock mode rather than minting a new key).
     **iOS remains unverified.**
   - ~~Only if that fails on device: implement the `corsProxy` path~~ — **not needed
     for GitHub on Android.** Keep the setting for exotic/self-hosted remotes. If it is
     ever implemented, still warn that **ciphertext transits the proxy**.
   - ~~Resume-triggered sync~~ **DONE and DEVICE-VERIFIED (2026-08-07)** on a Xiaomi
     M2101K6G (Redmi Note 10 Pro), **Android 16 / SDK 36**, LineageOS BP4A.251205.006,
     Obsidian 1.13.4. See "Mobile lifecycle and suspend safety" below for the design.
     Four experiments, all against a real remote:
     1. **Swipe-away with a dirty note — PASS.** No commit at swipe time (the server
        still advertised the pre-swipe commit on relaunch); leftover pushed on next
        launch. `onAppHide` fires on a HOME background and its push lands, but it
        cannot complete before a swipe kills the process.
     2. **Screen-sleep mid-cycle — PASS. The wedge is fixed.** A cycle stalled 337 s
        across the suspend was superseded on resume, the mutex was reclaimed, and a
        fresh cycle converged. **The fence was directly observed**: the abandoned cycle
        thawed, logged one `cycle.fetched` with no matching `cycle.start`, and then
        stopped dead at its checkpoint — no vault write, no index write, no push.
     3. **Resume during the passphrase modal — PASS.** The cycle sat 6 m 26 s
        backgrounded with the modal open, past both the 30 s stale bound and the 300 s
        watchdog, and was NOT superseded (`watchdogArmed: false`,
        `awaitingPassphrase: true`, generation unchanged at 6 before and after).
        Typing the passphrase completed **that same cycle**. No re-prompt loop.
     4. **Supersession under a long cycle — mechanism correct, but see the livelock
        bug candidate under "Known limitation" below.**
     The findings that drove it, both measured on Android:
     **`onunload` did NOT fire on swipe-away** — a note edited immediately before the
     swipe produced NO commit within 120 s (debounce raised to 3600 s and the safety
     interval disabled, so a push could only have come from `onunload`). The designed
     safety net held: the leftover was pushed on next launch (`cycle.start
     reason=startup` → `cycle.pushed`), so this was latency, not data loss.
     **A cycle interrupted by SCREEN SLEEP hung in "syncing…" holding the engine
     mutex**, completing only when the screen came back on.
   - ~~Lazy-load zxcvbn's dictionaries.~~ **DONE 2026-08-07.** `frequency_lists.js`
     measured **774.5 KB, 40.8 % of the bundle**, and is needed only when SETTING a
     passphrase — unlocking never scores anything.
     **Measured on this machine, before → after:**
     | | before | after |
     |---|---|---|
     | `main.js` | 1,947,147 B | 1,949,496 B |
     | bundle eval time (median of 5) | **120.4 ms** | **74.8 ms** |
     **The size did not drop, and cannot.** An Obsidian plugin is installed as exactly
     three files — `main.js`, `manifest.json`, `styles.css` — and the community
     installer fetches nothing else, so an esbuild-split chunk would simply be missing
     on a real install, and a runtime `import()` of a relative path resolves against the
     app origin rather than the plugin folder. Shipping the dictionary as an asset read
     through the vault adapter fails for the same installer reason. The bytes have to
     stay in `main.js`.
     What a dynamic `import()` buys instead is the launch cost: esbuild wraps each module
     in a lazily-invoked factory, so the dictionary object is only CONSTRUCTED on first
     use. Verified in the emitted bundle — `require_main()` (zxcvbn's entry) has exactly
     one call site, inside `loadZxcvbn()`. **Startup work down 38 %.**
     The gate is unchanged and now actually pinned: extracting it to
     `src/passphraseStrength.ts` made it testable for the first time (it used to live
     inside a Modal class in `main.ts`, which vitest cannot load). Mutation-tested —
     lowering MIN_PASSPHRASE_SCORE to 2 fails a test.
   - ~~Revisit the full-vault scan per cycle.~~ **RESOLVED 2026-08-07 — do not
     optimise it; it was never the problem.** Full profile of a 300-note cycle on the
     M2101K6G, after the staging fix, total 46.7 s:
     | phase | time | share |
     |---|---|---|
     | fetch | 1.4 s | 3 % |
     | **full-vault scan + encrypt + write** | **4.5 s** | **10 %** |
     | `commitAll` (walk 8.7 s + stage 18.2 s + tree 0.2 s) | 27.3 s | 58 % |
     | push | 7.3 s | 16 % |
     | post-push index + base snapshots | 6.2 s | 13 % |
     The scan reads and hashes every note every cycle and costs **10 %**. Removing it
     entirely — and losing the property that catches edits made while the plugin was not
     running — would buy a tenth of the cycle. Not worth it. The earlier worry was
     misdirected: the real cost was `git.add` rewriting the index once per file, which
     is fixed.
     What remains in `commitAll` is blob object writes through the fs adapter
     (18.2 s for 300 objects), which is the honest floor without packfiles. If cycle
     time ever needs attacking again, that is the target — not the scan.
   - ~~fs adapter edge cases under Capacitor.~~ **CLOSED 2026-08-07 on accumulated
     device evidence.** Five on-device sessions, and every adapter-touching path has now
     run on real Android hardware: init and clone of the shadow repo, fetch, staging,
     commit, push, force-push of a root commit, reset/checkout, blob reads, the hash
     index and base snapshots, a 300-note working tree, and a full history rewrite plus
     recovery. **Zero failures attributable to the adapter** across all of it — every
     fault found was elsewhere (Node globals missing, lifecycle, exclusion semantics,
     staging cost). Left open indefinitely this would just be an item nobody can ever
     discharge; the honest position is that the adapter is exercised harder than most of
     the codebase and has not been the problem. Reopen if a fault actually points at it.
   - **Android first** (`chrome://inspect` gives us the debug log remotely), iOS after.
     Verified 2026-08-07 that `chrome://inspect` DOES attach to Obsidian's Android
     WebView. Better still, the DevTools Protocol can be driven headlessly:
     `adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>` then
     `Runtime.evaluate` over the websocket — that is how the whole run was executed
     and how the plugin's own `log.contents()` was read without touching the phone.
     Note Obsidian's WebView console is NOT mirrored into logcat, so logcat alone is
     not enough. Under WSL2 the forwarded port binds on the Windows side.
   - **Measured on device (Redmi Note 10 Pro, Snapdragon 732G), for calibration:**
     Argon2id unlock **~830 ms** (CLAUDE.md's "0.4-0.7 s on phones" estimate is
     slightly optimistic — same order, but budget ~1 s on mid-range hardware; expect
     worse on low-end). Plugin enable-to-loaded ~1.4 s; cold start to WebView ready
     ~1.6 s. Obsidian's Native Heap PSS ~19.6 MB after several unlocks, with **no OOM
     or low-memory kill** — the fixed ~65 MB Argon2 WASM allocation caused no trouble
     on a 7.68 GB device, but that is NOT evidence for a 2-3 GB phone.
4. ~~**G2 Connect with GitHub**~~ — **DROPPED as a gate, 2026-08-07.** Parked, not
   deleted: see "Connect with GitHub" above. v1 ships PAT-only.
5. **G3 UI and test completeness** —
   - ~~Ribbon and status-bar affordances polished.~~ **DONE 2026-08-07.** Deliberately
     an affordance pass, not a redesign.
     Status bar states are now idle / syncing / **pending** / locked / error. "Pending"
     was the gap: after an edit the bar kept reading "synced 2m ago" while notes sat
     unpushed, which reads as done when it is not. It is derived at render time from
     `hasPendingWork()` rather than added as a new engine status, so no plumbing
     changed. Locked wording came from the earlier truth fix; this added only the
     `obsync-status-pending` / `obsync-status-locked` classes and their styling.
     **`hasPendingWork()` was widened on 2026-08-08** to cover work a cycle staged and
     then withheld, which `dirty` alone could not see — same gap, one path further along;
     see the Android smoke test. The render-time derivation is unchanged, so all three
     consumers (synced, idle, and `pending` on the locked status) still agree by
     construction.
     Ribbon: left click still syncs; right click opens a small menu (Sync now, Lock —
     disabled and relabelled while already locked, Copy debug log) so those actions do
     not require the command palette or the settings tab.
   - ~~Every setting verified to actually work.~~ **All four DEVICE-VERIFIED
     2026-08-07** (M2101K6G / Android 16). Two of the four were broken when tested, and
     **both were fixed the same day** — the detail is kept because the defect class
     recurred twice more and drove the settings-liveness sweep:
     - **Idle debounce — works, exactly.** Set to 10 s, the cycle fired 10.002 s after
       the edit; set to 120 s, it fired at 120.002 s and nothing fired before.
     - **Safety interval — was reload-only, now FIXED (2026-08-07).** The old
       behaviour: `startScheduler()` read `intervalMinutes` once at load, so a runtime
       change was silently ignored in BOTH directions — no interval cycle fired in
       150 s after changing it, and a stale 2-minute timer kept firing after it had
       been set to 0, coalescing a manual sync mid-test. Same defect class as the old
       `autoLockMinutes`: a settings control that does nothing until restart.
       Fixed with `SyncEngine.restartScheduler()`, called from the settings tab's save
       handler. It cancels and re-arms the interval (so 0 genuinely turns it OFF) and
       re-arms a pending debounce with the new delay, while leaving any in-flight cycle
       strictly alone — only timers are touched.
     - **Excluded folders — DATA-LOSS BUG FOUND LIVE, now FIXED (2026-08-07).**
       **The old behaviour, stated plainly:** excluding a folder that had ALREADY been
       synced made the next cycle **stage deletions for every note in it**. Those
       deletions were committed and pushed, removing the notes from the remote, and
       then propagated to every other device — to `.trash` with the default setting,
       **hard-deleted** with `trashOnRemoteDelete` off. So "stop syncing this folder"
       silently meant "delete it from the remote and from all my other devices". The
       excluding device kept its own copies, which is what made it survivable and also
       what made it easy to miss. Verified live: 307 tracked blobs → 305, index entries
       dropped, blobs gone from the remote tree. That is a data-loss class defect, and
       it is why this was release-blocking rather than a polish item.
       Cause: `stageLocalChanges` builds `present` from `isSyncable`-filtered paths, so
       a newly excluded note simply looked "gone from the working set" and fell into
       the `deleted` set.
       **Fixed semantics: excluded means UNTRACKED, in both directions, never deleted.**
       - Staging skips excluded paths AND never stages deletions for them; remote blobs
         are left untouched.
       - `integrateRemote` skips excluded paths for content and deletions alike, so a
         remote change to an excluded note is not applied locally either.
       - Index and base entries for excluded paths are **frozen, not dropped** — they
         are the resync baseline if the folder is un-excluded later, at which point the
         ordinary scan diff picks up whatever changed on either side.
       - The compact-recovery reclaim step skips excluded notes, so an excluded note
         legitimately absent from a rewritten remote is not mistaken for stranded.
       Tested on a 2-note scratch folder rather than `bulk/`: identical code path, but
       it avoided 300 deletions against a flaky DNS path and protected the fixture.
     - **Trash-on-remote-delete — works both ways.** With it ON, a note deleted on the
       desktop arrived in the phone's `.trash` (`remote.delete applied=true`). With it
       OFF, the next remote deletion removed the note with nothing added to `.trash`.
   - ~~Conflict-file device label confirmed against a live two-device conflict.~~
     **CONFIRMED 2026-08-07 — this closes the M2 caveat.** Same note edited differently
     on both devices, phone synced: local kept the phone's text, and the remote text
     landed in **`test (conflict from desktop 2026-08-07).md`** — labelled with the
     OTHER device's name, which is the fix that had never been seen working. No diff3
     markers in either file, `conflicts=1`, both files pushed.
     Only the phone's direction was exercised: the throwaway desktop harness drives
     `GitRepo` and crypto but has no sync engine, so it cannot produce a conflict file
     of its own. The label comes from `commitAuthorName(remoteOid)`, which is
     symmetric, and the attribution unit test covers the other direction.
   - ~~**`autoLockMinutes` is in the settings UI with NO implementation**~~
     **IMPLEMENTED and DEVICE-VERIFIED 2026-08-07** (M2101K6G / Android 16 / LineageOS
     BP4A.251205.006 / Obsidian 1.13.4). Design and invariants are in the security
     rules above. What was exercised on hardware, with `autoLockMinutes=2`:
     - Idle with the screen on: locked exactly at the deadline, status bar "Obsync:
       locked", and **no modal appeared unprompted** over several minutes.
     - Slept past the deadline: on wake the log showed
       `autolock.locked why=idle-across-suspend` — the WALL-CLOCK resume check did it,
       not the timer, which was frozen. And it was logged **3 ms before** `app.resume`,
       confirming the lock check runs first in `onAppResume`.
     - The resume-triggered prompt appeared 45 s later, the cycle parked on the modal
       for 73 s without being abandoned, and unlocking completed **that same cycle**.
     - **Mid-cycle deferral confirmed on hardware**: a deadline that expired while a
       background cycle was in flight logged `autolock.deferred`, then
       `autolock.locked why=deferred-until-cycle-settled` when the cycle settled.
     - Locked + dirty + backgrounded: `cycle.skipped-locked reason=background`, no
       modal, and the note pushed after the next unlock.
     The settings description now states the real costs: locking forgets the key, and
     each unlock re-runs Argon2 (~1 s on a phone, measured).
     One behaviour change worth knowing: the `Obsync: Lock` command now routes through
     the engine, so it shares the mid-cycle deferral instead of yanking the key out of a
     running sync.
   - ~~**`Obsync: Compact history` is a visible command that always throws.**~~
     **IMPLEMENTED and DEVICE-VERIFIED 2026-08-07** (same device). Live results:
     desktop compact produced **exactly 1 commit, `parents=0`**, and the tree was
     byte-identical — 306 blobs before and after, same paths, **zero blobs with a
     changed SHA** including `.vault-key.gpg`. The phone then recovered: logged
     `remote.rewritten`, `remote.converged onto=<root> applied=305`, pushed its dirty
     note on top (remote → 2 commits), **`conflicts=0`**, nothing reclaimed (correct,
     the tree was complete). The stale-compact guard refused with the fetch-first
     message and left the remote head byte-identical. Resurrection semantics confirmed
     too: a note deleted locally but NOT synced before a compact came back with its
     original content, and re-deleting it afterwards propagated cleanly.
     **This also closed the one discriminator case the unit harness cannot model** — a
     device with no shared ancestry meeting a genuinely rewritten remote.
     `squashAllHistory(message)` in `git.ts` is now a
     reusable primitive; the command wires it to a confirm dialog, runs it under the
     sync mutex, and **needs no unlocked session** (it rewrites git history over
     ciphertext already in the shadow tree — nothing is decrypted). The recovery path
     that lets every OTHER device survive the rewrite is documented under Merging.
     Two guards worth knowing, both added deliberately:
     - It **refuses to compact from a stale local state.** Force-pushing this device's
       tree over a remote that has commits we have not fetched would silently destroy
       another device's work, so it fetches first and refuses unless we already contain
       the remote tip.
     - It **refuses to run while a sync cycle holds the mutex**, because a squash racing
       a sync could force-push a half-staged tree.
   - ~~Conflict-file device label confirmed against a live two-device conflict.~~ **CONFIRMED** — duplicate of the item above, which carries the evidence from the combined device session (2026-08-07).
   - **README "Setup" must carry the whole PAT onboarding story.** This is the
     compensating item for dropping G2: with no "Connect with GitHub" button, the PAT
     is the ONLY way in, so it has to be excellent rather than adequate. Required:
     - The **manual "create an empty private repository first" step** — the one
       auto-create would have removed. Must state that the repo has to be genuinely
       empty, because any starter file makes the first commit.
     - The exact fine-grained PAT recipe: **Repository access → Only select
       repositories** (one repo, not all), **Contents: Read and write** (Metadata:
       Read is added automatically, nothing else needed).
     - **Short expiry recommended**, plus what expiry actually looks like when it
       hits. **The README wording and `explainRemoteError`'s 401 advice must say the
       same thing** — a user who hits the error and then searches the README should
       land on matching words, not two different explanations of one event.
     - **Mobile honesty note:** typing a 93-character token on a phone keyboard is
       genuinely unpleasant, and Obsync provides **no QR pairing and no device flow**
       to avoid it. Say so plainly and suggest copy-paste via whatever channel the
       user already trusts. Do not imply a smoother path exists.
     *Status: verified 2026-08-07 that README §1 and §2 cover the empty-repo step,
     single-repo scoping, Contents: Read and write, and the short expiry recommendation;
     the mobile note and the wording alignment were added at the same time.*
     ~~*What remains is a read-through of the whole flow on a fresh account.*~~
     **DONE 2026-08-08: the setup was driven by following the README literally, with a
     fresh repo and a freshly minted PAT, and the instructions carried a new install
     through to a working first sync.** Three gaps found by doing it rather than reading
     it, all still OPEN:
     - **No install instructions for an end user.** The README explains the repo and the
       PAT but never says how to get the plugin into a vault. Until directory listing
       lands that means BRAT or a manual `main.js`/`manifest.json`/`styles.css` drop, and
       the pre-release reader is exactly the person who needs it spelled out.
     - ~~**Nothing warns that a PUBLIC repo leaks the whole note tree.**~~
       **FIXED 2026-08-08.** Filenames and folder structure are deliberately plaintext,
       so a public repo publishes every note title; the README said to create a private
       repo but never said what goes wrong otherwise, and nothing checked. Now
       `src/repoVisibility.ts` probes `GET /repos/:owner/:name` at setup (when the URL
       changes) and again before the first push to an unacknowledged URL, warns that
       titles and folder names are world-readable while contents stay encrypted, and
       records the acknowledgment **per repo URL**.
       **It never blocks and it fails OPEN.** Publishing an encrypted vault in the open
       is a legitimate choice; and an unknown answer — a non-GitHub host, offline, rate
       limited, or a Contents-only token that cannot read repository metadata — pushes
       normally and says nothing. A `"public"` verdict is always a positive fact from
       the API, never inferred from a failure. Declining holds the push and leaves the
       note pending rather than marking it synced, so nothing is lost; background cycles
       then stay silent and only a user-initiated sync asks again.
     - ~~**The recovery key is never offered at vault creation.**~~ **FIXED 2026-08-08.**
       It existed only as a settings action and a post-reset prompt, so a user who set a
       passphrase and never opened settings had no recovery path at the one moment it is
       cheapest to create. `PassphraseSession.justMintedVaultKey()` is now true for the
       single unlock that minted the key, and `main.ts` offers the export from the same
       `onStatus` hook as the post-recovery offer. Consume-once, so "Not now" is final
       for the session rather than nagging, and Settings -> Recovery key still works.

**After the first release**

6. **Polish** — ~~auto-lock~~ (done, pulled into G3), Change passphrase (re-wrap,
   O(1)), Rekey vault, compact history (unless pulled into G3).

## Desktop acceptance run (2026-08-07/08) — supersedes the M1 gate

**This is now the desktop acceptance baseline.** The `0.1.0`-era M1 run is history: the
buffer polyfill, batched and scoped staging, lazy zxcvbn, exclusion semantics,
auto-lock, compact, binary support and the password trio all landed after it.

| | |
|---|---|
| Date | 2026-08-07 into 2026-08-08 |
| Obsidian | **1.13.4** |
| OS | **Windows 11 Pro 10.0.26200** |
| Vaults | two real vaults, `laptop-a` and `laptop-b` |
| Remote | a fresh private GitHub repo (deleted and recreated, which re-armed the once-per-repo empty-remote path) |
| Auth | a fine-grained PAT minted per the README's exact recipe |
| Method | vault A installed by following the README **literally**; every claim checked against the GitHub REST API and against decrypted blobs, not against the plugin's own reporting |

### Verdict

| # | Step | Verdict |
|---|---|---|
| 1 | Fresh install per README; empty vault into empty repo; recovery-key round trip | PASS — zero-refs path and `defaultBranch` fallback both exercised; root commit `9b05dab9`; recovery key round-tripped including reading `0` as `O` |
| 2 | Populate A: folders, 2 images, a PDF; verify via API | PASS — 7 blobs, ciphertext confirmed, overhead as expected (recorded here as a flat 59 bytes; corrected 2026-08-08 to the size-dependent table under "Size behaviour") |
| 3 | Second device joins per README | PASS — B prompted to unlock (not create); all 6 files byte-identical |
| 4 | Steady state both ways, deletion, debounce coalescing | PASS — `remote.delete applied=true` into `.trash`; **5 rapid edits → exactly 1 commit**, fired 45.4 s after the last edit |
| 5 | Conflicts, text and binary, both directions | PASS — clean diff3 `decision=merged`; genuine overlap labelled with the **other** device in both directions; binary `reason=binary`, both PNGs byte-exact |
| 6 | Password trio live | PASS — Change passphrase **O(1)** (exactly one blob changed); recovery-key unlock survives a passphrase change; Reset from **LOCKED** rotated the key, old key can no longer decrypt, B recovered with its unsynced edit merged and its unique note reclaimed |
| 7 | Compact history | PASS — stale guard refused and left the remote untouched; after syncing, **1 root commit, 10 blobs, zero changed SHAs**; dialog carries the resurrection sentence |
| 8 | Excluded folders | PASS — **zero deletions**, remote 13→13, index entries frozen and later used as the resync baseline |
| 9 | Auto-lock and scheduler at runtime | PASS with one finding (below) — lock at exactly 120 s, background cycles did **not** re-base it, `cycle.skipped-locked` while locked, interval `0` genuinely off |
| 10 | Lazy zxcvbn | PASS — `require_main` called from exactly one site inside `loadZxcvbn`; **plugin load 87.5 ms**, dictionary costs +1.3 MB only on first scoring |

Both vaults finished converged on one commit, 13 files, byte-identical, settings restored.

### The bug this run existed to find

**A conflict could silently and permanently destroy a local edit.** Full writeup in
`git.ts` `stageWorkingTree` and at the `setSynced` guard in `syncEngine.ts`; in short:

- The conflict path writes one shadow path **twice inside a second** — check out the
  remote blob, then re-encrypt the local version over it — and encryption is
  size-stable, so both writes were 124 bytes.
- isomorphic-git 1.40.0's `compareStats` compares **`mtimeSeconds` only** (the
  nanosecond fields are normalised and then never referenced) and implements none of
  real git's racy-clean re-check, so it returned the index's oid without reading the
  file. The note was never staged: `changed=2 staged=1`.
- The cycle then marked it synced anyway, so nothing ever retried. When the remote next
  touched that note the merge read base == local, chose remote-wins, and overwrote the
  only surviving copy — no conflict file, no trash, no notice. Observed end to end.

**Why the suite could not catch it:** `tests/fakeAdapter.ts` advanced its clock a full
second on *every* write, so two writes could never share an mtime. The fake was more
forgiving than reality on precisely the axis that mattered. It now has a scoped
`freezeMtime(path)`, and the regression fails against the old code.

Fixed in both layers, each mutation-tested: staging never lets a stat comparison veto a
path the caller named (the caller derived it from plaintext hashes, so the comparison
can only produce a false negative), and the index records a note as synced only once a
commit has actually captured it.

### Other findings, all fixed in the same session

- **Pulled content was re-encrypted and pushed straight back.** `applyRemoteContent`
  never told the index about content it had applied verbatim, so the same cycle saw it
  as a local edit. A device joining an N-note vault re-uploaded all N. Previously masked
  by the stat collision above, which made fixing that a prerequisite for even seeing it.
- **Change passphrase showed first-run copy** — "if you forget it, the synced notes are
  unreadable", which is both wrong and alarming when rotating a working passphrase, and
  it omitted the compromise caveat the settings description promises.
- **The recovery-key offer only appeared on the startup path.** It is now driven from
  the single `onStatus` callback, so all three prompting triggers get it; there are five
  manual-sync call sites and wiring them individually is what caused the gap.
- **The reset dialog claimed "Nothing they hold locally is lost".** Only *unsynced*
  changes survive on other devices; already-synced content is replaced by this device's
  version. Observed: a previously synced image on B was overwritten and exists nowhere.

### Still open — nothing

~~**Enabling auto-lock does not arm it.**~~ **FIXED 2026-08-08.** `restartScheduler()`
re-armed the interval and debounce only; the auto-lock deadline was armed exclusively by
`noteUserActivity()` — a vault edit, a manual sync, or an unlock — so setting
`autoLockMinutes` and walking away never locked the vault (watched for 6 minutes).
Auto-lock was correct once armed. Now applied from the settings save handler via
`applyAutoLockSetting()`, mutation-tested in both directions.

Because this was the SECOND read-once defect after the safety interval, every setting
was then swept for the same shape — see "Settings liveness" above. That sweep found a
third: `resetBranchCache()` had zero callers, so changing the repository URL kept
syncing under the previous repo's default branch.

### Harness notes for whoever repeats this

- **Attaching CDP un-throttles a backgrounded Obsidian window**, so its pending debounce
  and interval timers fire immediately, before your expression runs — the desktop twin
  of the Android rule. Disarm the scheduler (`interval 0`, `debounce 9999`) on any vault
  you are not actively driving, or you will attribute your own setup to the product.
  Three observations in this run were initially misread that way.
- **Obsidian 1.13 opens Settings in a SEPARATE window** whose url is `about:blank`, and
  plugin modals invoked from a settings tab render *there*, not in the main window.
- **`Notice.noticeEl` is the inner `.notice-message`**, not the outer `.notice`.
  Clicking the outer element fires nothing, because events bubble up, not down.
- **Never leave a scripted passphrase prompt installed.** Stubbing `session.prompt` to
  avoid GUI round-trips is convenient until the passphrase changes underneath it:
  `unlockLoop` has no attempt cap, so it retried forever, re-running Argon2 each pass
  and saturating the renderer until Obsidian had to be killed. Harmless for real users,
  who have a Cancel button — but worth knowing before any non-interactive prompt ships.

## Android smoke test (2026-08-08) — discharges the pre-tag gate

| | |
|---|---|
| Date | 2026-08-08 |
| Device | Xiaomi **M2101K6G** (Redmi Note 10 Pro, `sweet`), **Android 16 / SDK 36**, LineageOS BP4A.251205.006 |
| Obsidian | 1.13.4, system WebView Chromium 149.0.7827.114 |
| Bundle | `main.js` 1,985,452 B, manifest `0.2.0` — **the bundle AS TESTED**; the shipping one is larger because the two fixes below landed after this run |
| Vault | `/sdcard/ObsyncTest`, 303 files including the 300-note `bulk/` fixture |
| Remote | a fresh private repo, verified through the GitHub REST API rather than the client's own claims |
| Peer | `scripts/peer-device.mjs` |

The gate existed because the staging fix, the `applyRemoteContent` index fix, the
public-repo probe, the recovery-key-at-creation offer and the auto-lock arming fix all
landed after the last on-device session. **Reset encryption was in that same batch and
had been missed** — it shipped in `5f8c302` alongside the desktop acceptance run, so it
was desktop-verified only. It was added to the run.

### Verdict

| # | Path | Verdict |
|---|---|---|
| 1 | Bundle loads and runs on Android | PASS |
| 2 | Fresh mint into an empty repo, 303-note first push | PASS |
| 3 | Recovery key offered at creation | PASS |
| 4 | `applyRemoteContent` index fix | PASS |
| 5 | Conflict-path staging fix | PASS |
| 6 | Clean diff3 merge | PASS |
| 7 | Auto-lock arming, firing and disarm | PASS |
| 8 | Public-repo probe — public / decline / accept / fail-open | PASS, plus one reporting defect |
| 9 | Reset encryption from a locked session, 305 notes | PASS |

**The load check is the one that justified the gate.** `Buffer`, `require` and `process`
are all `undefined` in the WebView, so the polyfill and the injected shim are genuinely
carrying the bundle — the failure mode that bit twice on 2026-08-07 and is invisible to
both a green desktop build and the unit suite. Pre-ship greps agreed: only
`require("obsidian")` survives, and all 55 real `Buffer` uses resolve through
`import_buffer.Buffer`.

The two data-loss-adjacent fixes, stated as the log lines that distinguish them:
- **Conflict staging: `changed=2 staged=2`.** The desktop bug produced `changed=2
  staged=1` — conflict file staged, re-encrypted local version vetoed by the
  `mtimeSeconds`-only stat comparison, note marked synced anyway so nothing retried.
  Confirmed against decrypted blobs: remote `test.md` held the PHONE's text, the conflict
  file the peer's, no diff3 markers, conflict file labelled with the other device.
- **`applyRemoteContent`: `unchanged=304 changed=0`** after pulling a peer note, and the
  REST API confirming the phone added **no commit**. Before the fix a joining device
  re-uploaded every note it had just downloaded.

Reset encryption re-encrypted 305 notes from a locked session to a single root commit,
after which the old passphrase and the old recovery key both failed — and failed at
**different layers**, which is the split the design calls for: the passphrase at the
unwrap (`Session key decryption failed`, the re-promptable path), the recovery key at
note decryption (`Modification detected`).

### Two defects found, both fixed the same day

Both are **test-covered, NOT device-verified** — no second device session was run for
them. That verification rides on the first post-release session.

1. **Status read "synced" after a held push.** Declining the public-repo warning left the
   bar reading "Obsync: synced just now" while the note was deliberately withheld. The
   safety property held — the index was not advanced, and the next cycle re-staged the
   note — so this was reporting only. Cause: `hasPendingWork()` consulted `dirty`, which
   every cycle clears whether or not anything reached the remote, so work could be
   unpublished without being dirty. **Same class as the G3 locked-status fix**, one path
   further along: the bar answers "is everything published?", not "did a cycle run?".
   Fixed with an `unpublishedCount` recomputed on every completed cycle — recomputed, not
   accumulated, so reverting the edit clears it rather than pinning the bar to "pending".
   `hasPendingWork()` widened for the status; a separate `hasPublishableWork()` keeps
   `onAppHide` unchanged, because held work cannot be published without the user present
   and a hide-triggered cycle would re-encrypt the whole set at the exact moment the
   WebView freezes.
2. **`decision=identical` did not record the index.** `new-locally` and `remote-wins`
   both call `setSynced`; `identical` only logged, so a note whose bytes already matched
   the remote stayed unrecorded, the next full-vault scan called it changed, and it was
   re-encrypted and pushed despite the remote holding identical bytes. Observed directly:
   a device rejoining with a cold index took all 305 notes back as `identical`, then
   re-encrypted and re-pushed every one. Efficiency only — it converges and loses
   nothing — but on a phone it is a full vault re-encrypt. Fixed by calling `setSynced`
   there too, safe for exactly the reason the other two branches are: the bytes are
   already on the remote at the tip being converged onto.

### The finding that was not a bug: a repo replaced under a device

The vault's configured remote had been **deleted and recreated** by the desktop
acceptance run, which silently repointed the phone at an unrelated vault under the same
URL. Because `vaultKeyStore.read()` prefers the REMOTE key blob, every unlock attempt was
unwrapping a *different vault's* `.vault-key.gpg` — both 140 bytes with the same OpenPGP
header, different salt and ciphertext. **A completely correct passphrase is rejected
every time, and nothing in the message distinguishes this from a forgotten one.**

This is worth knowing before anyone reaches for Reset encryption in that state, since
with the wrong repository configured Reset would overwrite it with this device's vault.
The README troubleshooting entry now carries both causes and how to tell them apart.

**Obsync identifies a vault by the key blob in the repository, not by the URL.** The
existing "may have been changed on another device" wording covers the symptom; the cause
here is a repository identity swap rather than a rotation.

### Harness notes for whoever repeats this

- **`adb.exe forward` binds on the WINDOWS loopback**, which WSL2's NAT cannot reach.
  The CDP driver has to run under Windows `node.exe`, not WSL node.
- **`document.querySelector(".modal")` returns the first modal in DOM order, not the
  topmost.** On mobile the settings tab is itself a modal, and it contains the word
  "passphrase" (the *Change passphrase* action), so loose text matching selects the wrong
  dialog. The public-repo warning was initially recorded as "did not appear" when it was
  simply second in the stack, and one careless selector typed a passphrase into the
  Repository URL field. Match on the `h2` heading, and enumerate `querySelectorAll` before
  concluding a dialog is absent.
- The rule from the previous session still holds: **never attach CDP while the app is
  backgrounded**, and disarm the scheduler (`interval 0`, `debounce 9999`) on any vault
  you are not actively driving.

## On-device verification log (two devices)

**Executed 2026-08-07.** Device: Xiaomi **M2101K6G** (Redmi Note 10 Pro), **Android 16
/ SDK 36**, LineageOS BP4A.251205.006, Obsidian 1.13.4, WebView Chromium 149. Peer: a
throwaway Node harness driving the real `GitRepo` + `src/crypto`. Remote: a real private
GitHub repo, verified through the REST API rather than the client's own claims.

Everything planned was executed and passed. Details live with each item above
(auto-lock, compact, the four settings, the conflict label). What follows is what a
future session still needs.

**Pre-flight, answered before touching the devices.** "Does `git.fetch` update a
non-fast-forward remote-tracking ref, or refuse?" — it **updates it, without throwing**.
Answered deterministically against a local `git http-backend` smart-HTTP server, so no
token was needed: tracking ref moved from the old head to the force-pushed root commit.
Recovery therefore starts correctly. The same scenario is now step 7 of
`scripts/live-remote-check.mjs` so it is re-checked against the real server too.

### Findings from this session, and what happened to them

All five were fixed in the follow-up batch, and all five are now **DEVICE-VERIFIED
(2026-08-07, M2101K6G / Android 16)**, smoke-tested at the start of the livelock
session:
- **Exclusion (the data-loss one): confirmed dead on hardware.** Excluding an
  already-synced folder staged **0 deletions**, the remote tracked-blob count was
  **306 → 306**, the excluded blobs survived, and the index entries stayed frozen as
  the resync baseline. Before the fix this removed the notes from the remote.
- **Interval at runtime:** set to 3 s it fired; set to 0 it stopped firing — both
  without a reload.
- **Locked status:** "Obsync: locked" and "Obsync: locked — changes pending",
  `{kind:"locked", pending:true}`.
- **Freeze:** a real `freeze` event logged `app.freeze pending=true` and started **no**
  cycle.
- **Retry backoff:** no DNS transient occurred during this session, so the 3 s pause
  went unexercised on device. Still open as an observation rather than a verification.

1. **Excluded folder deleted its notes from the remote** — data-loss class, the
   release blocker. Fixed: excluded now means untracked in both directions, never
   deleted, with index and base entries frozen as the resync baseline. Full writeup
   with the old behaviour is under the G3 settings item above.
2. **Safety interval ignored runtime changes** — fixed via `restartScheduler()` from
   the settings save handler; interval 0 can now turn the timer off without a reload.
   Details under the same G3 item.
3. **Status bar claimed "synced" while locked.** A cycle skipped by
   `cycle.skipped-locked` returns a normal empty outcome, so `requestSync` could not
   tell it apart from a real sync and stamped `{kind:"synced"}` over `{kind:"locked"}`.
   Observed live as "Obsync: synced 1m ago" with the vault locked and nothing synced.
   Fixed: the success branches of `requestSync` and `runExclusive` ask the SESSION, not
   the outcome — if the vault is locked at the end of a cycle the status is locked.
   The locked status now also carries `pending`, so edits waiting on an unlock read as
   "locked — changes pending" rather than implying saved work.
4. **Chromium `freeze` triggered a background push.** `freeze` fires as execution
   stops, so the request it started was guaranteed to stall — observed on device,
   superseded on the next resume. Fixed: `freeze` is now bookkeeping only
   (`onAppFreeze` logs and returns). `visibilitychange` fires earlier and remains the
   push trigger.
5. **The 1 s retry pause was too short.** Four DNS transients in one session, one
   outlasting the pause entirely, wasting the retry. Fixed: `DEFAULT_RETRY_DELAY_MS`
   raised to **3 s**, still exactly ONE retry and still scoped to idempotent requests.
   A longer ladder was rejected deliberately — it would widen the window in which a
   cycle merely looks hung, which is what the request timeout exists to bound, and the
   safety interval is already the backstop for long-tail failures.

### Method notes for whoever repeats this

- **Never attach CDP while the app is backgrounded** — it un-freezes the page and voids
  the measurement. Foreground first, then attach, then read.
- The phone being on the **lock screen** also counts as hidden: a cycle stalled 148 s
  that way before resume-supersede reaped it. Set `stay_on_while_plugged_in` AND make
  sure the device is actually unlocked, or the timing experiments measure the wrong thing.
- Argon2 unlock on this hardware: **~1.6 s cold** (first unlock in a fresh process),
  **~0.9 s warm**. Budget the cold number for first-launch UX.
- The token can be lifted from the phone rather than pasted into a chat:
  `adb shell cat <vault>/.obsidian/plugins/obsync/data.json` piped straight into a file.
- `powershell.exe -File <script> -TimeoutSec N` — the timeout flag must come AFTER
  `-File`, or PowerShell tries to run it as a command and every call silently fails.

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

`scripts/peer-device.mjs` is a **second device**, for on-device sessions. Same technique
— bundles `src/` and drives the real `GitRepo` plus `src/crypto` over a filesystem
DataAdapter — but where the live-remote check exercises the network boundary, this one
exists to put ciphertext on the remote and read back what the device under test pushed,
so the device's own reporting is never the thing being trusted. It is deliberately NOT a
sync engine: no hash index, no base snapshots, no merge path.

```
GIT_URL=… GIT_TOKEN=… OBSYNC_PASSPHRASE=…   # or OBSYNC_RECOVERY_KEY=OBSY1-…
node scripts/peer-device.mjs <put|putfile|get|getfile|rm|ls|tip|state> [args] [--dir DIR]
```

`--dir` reuses a scratch directory so the shadow repo stays warm across invocations.
This is what creates two-device conflicts: edit on the phone without syncing, `put` a
competing version here, then sync the phone. Every device session before 2026-08-08
rebuilt a throwaway version of this and threw it away; it lives in the repo now so the
next one does not.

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

**DO NOT "clean up" the ~300-note fixture in the test repo.** The Android test vault
and its remote deliberately hold a `bulk/` folder of ~300 small notes (303 files
total). It is the measurement baseline for the long-cycle livelock and for the item 5
`commitAll` cost — the 85.8 s / 59 %-in-commit numbers recorded above were taken
against exactly this fixture, and the follow-up session's target ("300-note initial
sync completes despite an app-switch every 20 s") needs it to stay comparable.
Deleting it silently invalidates the before/after comparison.

**This covers the network boundary only.** The M1 acceptance gate remains two real
Obsidian vaults syncing through a test repo.
