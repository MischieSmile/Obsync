# Releasing Obsync

Checked against the Obsidian developer docs and the BRAT developer guide on
**2026-08-07**. Requirements move; re-check the linked pages before a release rather
than trusting this file.

- <https://docs.obsidian.md/Plugins/Releasing/Submit+your+plugin>
- <https://docs.obsidian.md/Reference/Manifest>
- <https://github.com/TfTHacker/obsidian42-brat/blob/main/BRAT-DEVELOPER-GUIDE.md>

## The tag rule

**The git tag must equal `manifest.json`'s `version` EXACTLY, with no `v` prefix.**

Obsidian's installer and BRAT both resolve a release by matching the tag against the
manifest version. `v1.0.0` does not match `1.0.0` and the plugin will not install.
Versions must be semver `x.y.z`.

BRAT additionally wants the **release name** to match too — tag, release name and
manifest version all identical, e.g. all three `1.0.0-beta.1`.

## Release assets

Attach these to the GitHub release **as binary attachments**, not just as repo files:

- `main.js` (required)
- `manifest.json` (required)
- `styles.css` (optional — Obsync has one, so include it)

The installer downloads exactly these. **Anything else in the repo is not shipped**,
which is why the zxcvbn dictionaries have to stay inside `main.js` rather than being a
separate asset (see CLAUDE.md, G1).

**`main.js` is gitignored on purpose.** It is a build artifact, not source: it does not
appear in the tree, and the copy you attach to the release is whatever `npm run build`
just produced. So the release assets come from your working directory, not from a
`git archive` or the GitHub-generated source zip. Check its byte size against the one
recorded in the pre-release checklist before attaching, so a stale build cannot ship.
`manifest.json` and `styles.css` ARE tracked and can be taken from the tree.

## Repository requirements

| Requirement | Status |
| --- | --- |
| `README.md` describing purpose and usage | ✅ present |
| `LICENSE` file | ✅ MIT, present |
| `manifest.json` in the repo root | ✅ present |

## manifest.json field check

Required fields for a plugin, all present:

| Field | Required | Current value | OK |
| --- | --- | --- | --- |
| `id` | yes | `obsync` | ✅ lowercase, no `obsidian`, does not end in `plugin` |
| `name` | yes | `Obsync` | ✅ |
| `version` | yes | `0.2.0` | ✅ matches `package.json` and `versions.json` |
| `minAppVersion` | yes | `1.4.0` | ✅ |
| `description` | yes | present | ✅ |
| `author` | yes | `MischieSmile` | ✅ |
| `isDesktopOnly` | yes | `false` | ✅ correct — Android is verified |
| `authorUrl` | optional | set | ✅ |
| `fundingUrl` | optional | **absent** | ✅ correct — the docs say to omit it unless you actually accept donations, and it must point at a real donation page (GitHub Sponsors, Ko-fi, etc.), never a product page |

`versions.json` is **not** a submission requirement, but it is what lets older Obsidian
versions resolve a compatible plugin version. Keep it updated: add
`"<new plugin version>": "<minAppVersion>"` on every release.

Current `versions.json`: `{ "0.2.0": "1.4.0" }`.

## Version to release — DECIDED: `0.2.0`

**`0.1.0` is burned.** That tag is a historical marker — the first desktop build that
passed a two-vault acceptance run — with no GitHub Release attached and nothing
installable behind it.

**The first release is `0.2.0`**, and all three files were bumped together on
2026-08-08:

| file | value |
|---|---|
| `manifest.json` | `"version": "0.2.0"` |
| `package.json` | `"version": "0.2.0"` |
| `versions.json` | `{ "0.2.0": "1.4.0" }` |

`versions.json` deliberately no longer lists `0.1.0`. It maps a plugin version to the
minimum app version that can run it, and advertising a version with no downloadable
release would point Obsidian at something that does not exist.

**A plain `0.2.0` rather than `0.2.0-beta.1`**, even though this ships as a
pre-release. The beta-ness is carried by the GitHub release's **pre-release flag**,
which is what BRAT and the directory actually read; putting a prerelease suffix in
`manifest.json` risks tooling that expects a plain semver there, and it would force a
second bump to `0.2.0` for no benefit.

## Two possible first-release paths

These are alternatives, and the choice is a judgement call rather than a technical one.

### Path A — BRAT beta first  ← **CHOSEN 2026-08-08**

Ship a pre-release, let testers install it through BRAT, then submit to the directory
once iOS is settled and real users have exercised it.

What it requires:

1. ~~Bump the version to a beta semver~~ **DONE:** `0.2.0` in `manifest.json`,
   `package.json` and `versions.json` — see "Version to release" above for why the
   suffix lives on the GitHub release rather than in the manifest.
2. `npm run build`, then create a GitHub release whose **tag and title are both**
   `0.2.0`, marked **pre-release**.
3. Attach `main.js`, `manifest.json`, `styles.css`.
4. Testers run **BRAT: Add a beta plugin for testing** and paste the repo URL.

The README's [Installing](README.md#installing) section already documents this path for
testers, plus a manual three-file install, with the directory route marked *pending*.

Why this first: the directory submission is a one-way door in reputational terms — the
plugin becomes installable by everyone the moment it is merged, including on iOS, which
**nobody has tested**. BRAT reaches people who have opted into running unfinished
software and who report problems. It also needs no review latency, so it can happen
immediately.

Note BRAT works from GitHub releases and ignores the old `manifest-beta.json`
convention; do not add one.

### Path B — straight to the community directory

Submit to `obsidianmd/obsidian-releases` and wait for review.

What it requires: everything in Path A minus the pre-release flag, plus a PR adding the
plugin to the community list, plus passing review. Review can ask for changes, and the
plugin is public the moment it merges.

**Not recommended yet**, for one concrete reason: `isDesktopOnly` is `false`, so the
directory will offer Obsync to iOS users, and iOS is completely untested. Either test
iOS first, or ship desktop+Android through BRAT while that happens.

## Part 1 — Verified pre-tag

Everything here is done and evidenced. Re-run it for the next release; the dates say
what was true for `0.2.0`.

- [x] `npm run build` passes (typecheck + bundle). — 2026-08-08
- [x] `npm test` passes. — 325 tests, 15 files, 2026-08-08 (319 before the two
      post-smoke fixes)
- [x] `manifest.json`, `package.json` and `versions.json` all carry the same new
      version. — all three at `0.2.0`
- [x] `versions.json` has an entry mapping the new version to its `minAppVersion`. —
      `{ "0.2.0": "1.4.0" }`
- [x] **A real desktop acceptance run on the current bundle.** — done 2026-08-07/08 on
      Obsidian 1.13.4 / Windows 11 Pro 10.0.26200, two vaults, fresh repo, fresh PAT,
      installed by following the README literally. All ten steps passed. It found a
      data-loss bug in the conflict path (now fixed and mutation-tested) and four
      smaller defects. Full verdict table in CLAUDE.md, "Desktop acceptance run".
- [x] README status block matches reality (platforms, what is not built). — verified
      2026-08-08; Installing section added, directory route marked pending.
- [x] **Android smoke test on the current bundle.** — done 2026-08-08 on a Xiaomi
      **M2101K6G** (Redmi Note 10 Pro), **Android 16 / SDK 36**, LineageOS
      BP4A.251205.006, Obsidian **1.13.4**, WebView Chromium **149.0.7827.114**, against
      a fresh private GitHub repo verified through the REST API. All five paths that
      landed after the last on-device session passed, plus **Reset encryption**, which
      was in the same batch and had also never run on Android. The bundle **loads** —
      `Buffer`, `require` and `process` are all `undefined` in the WebView, so the
      polyfill and shim are carrying it. Full verdict table in CLAUDE.md, "Android smoke
      test". Two defects found and fixed the same day; see below.
- [x] Repo hygiene sweep — tracked tree clean, no credentials, no real test-run repo
      URLs, no device serials, no absolute local paths. — 2026-08-08
- [x] **Release artifact identity, `0.2.0`** — built clean from the tagged tree
      2026-08-08:

      | | |
      |---|---|
      | `main.js` | **1,987,007 bytes** |
      | sha256 | `467dd794079c7c3b3ee86a841825288786eb691ae1aa5fccfece3f0fc4796b99` |

      Both post-smoke fixes confirmed present in the bundle (`unpublishedCount`,
      `hasPublishableWork`, `setSynced(notePath, localBytes)`), and the only surviving
      bare require is `require("obsidian")` — the mobile-load check from CLAUDE.md.

### When a future release must repeat the device smoke test

**Repeat it whenever device-relevant code changed since the last device session.** That
is nearly everything: the bundle itself, anything touching the fs adapter, lifecycle,
scheduling, crypto, or the network client.

This is a standing lesson rather than a precaution. Before the 2026-08-08 run the
argument for skipping it was "none of these changes is Android-specific" — and that is
the exact reasoning the desktop acceptance run had just disproved, having found a
data-loss bug the 279-test suite structurally could not express. The Android run then
found two more. **A green desktop build and a green suite say nothing about a real
mobile runtime.**

The cheap version is: install the bundle, confirm the plugin LOADS (the highest-value
single check — `Buffer`/`require`/`process` are all `undefined` in that WebView), then
one sync, one conflict, one lock/unlock.

## Part 2 — Manual release acts

**These require GitHub credentials and are done by hand.** Kept here so the next release
does not have to rediscover the order.

1. **Revoke any PATs used during testing.** GitHub → Settings → Developer settings →
   Personal access tokens → Fine-grained tokens. Test tokens are throwaway by design and
   may have been pasted into transcripts or logs.
2. **Delete throwaway test repositories** created for the run.
3. **Fast-forward `main`** to the release commit and push.
4. **Tag**, with the tag exactly equal to `manifest.json`'s `version` and **no `v`
   prefix**, then push the tag.
5. **Create the GitHub Release** on that tag: title identical to the tag, **pre-release
   box ticked** for a beta, and attach `main.js`, `manifest.json`, `styles.css` as
   files. Check `main.js`'s byte size against the pre-release checklist first — it is
   gitignored, so the only copy is your local build and a stale one would ship silently.
6. **Tell testers** the BRAT install path (repo URL + *BRAT: Add a beta plugin for
   testing*).

### Fixed after the Android smoke test, test-covered but not device-verified

Both were found by the 2026-08-08 device run and fixed the same day. **Neither has been
re-checked on hardware** — no second device session was run. That verification rides on
the first post-release session, and it is cheap: both are visible in the debug log and
the status bar.

- **Status read "synced" after a push held by the public-repo warning.** Reporting only —
  the index was never advanced, so nothing was lost and the next cycle re-staged the
  note. `hasPendingWork()` now counts staged-but-held work; `onAppHide` uses a separate
  `hasPublishableWork()` so backgrounding does not start a cycle for a push that cannot
  land. Mutation-tested.
- **`decision=identical` did not record the index**, so a device whose bytes already
  matched the remote re-encrypted and re-pushed them — observed as all 305 notes on a
  cold-index rejoin. Efficiency only. Mutation-tested.

Suite: **325 tests** (up from 319).

### Known and accepted for 0.2.0

Ship-blocking judgement calls, recorded so the release is deliberate rather than
optimistic:

- **iOS is completely untested.** This is the whole reason for Path A.
- **Gitea / Forgejo are untested.** Documented as such in the README.
- **Rekey vault is not built.** Deliberately absent rather than present-and-broken; the
  other three password operations are built and were exercised live.
- **Changing the repository URL does not rebuild the shadow repo.** Pointing at a
  genuinely different vault is a re-setup, not a settings tweak. See CLAUDE.md.

## Cutting the release — the commands

```bash
npm run build                        # main.js is gitignored; this IS the release asset
git switch main && git merge --ff-only <release-branch>
git push origin main

git tag 0.2.0 <sha>                  # NO v prefix; must equal manifest.json's version
git push origin 0.2.0
```

Then create the GitHub release against that tag, title it the same string, attach the
three files, and tick **pre-release** for a beta.

Note the tag is created on an explicit SHA rather than on whatever `HEAD` happens to be,
so the tag cannot drift if the branch moves between the merge and the tag.
