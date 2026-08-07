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
| `version` | yes | `0.1.0` | ⚠️ see "Version to release" below |
| `minAppVersion` | yes | `1.4.0` | ✅ |
| `description` | yes | present | ✅ |
| `author` | yes | `MischieSmile` | ✅ |
| `isDesktopOnly` | yes | `false` | ✅ correct — Android is verified |
| `authorUrl` | optional | set | ✅ |
| `fundingUrl` | optional | **absent** | ✅ correct — the docs say to omit it unless you actually accept donations, and it must point at a real donation page (GitHub Sponsors, Ko-fi, etc.), never a product page |

`versions.json` is **not** a submission requirement, but it is what lets older Obsidian
versions resolve a compatible plugin version. Keep it updated: add
`"<new plugin version>": "<minAppVersion>"` on every release.

Current `versions.json`: `{ "0.1.0": "1.4.0" }`.

## Version to release

**`0.1.0` is already taken.** The existing `0.1.0` git tag is a historical marker — the
first desktop build that passed a two-vault acceptance run — and CLAUDE.md is explicit
that it is not a release target and has no GitHub Release attached.

So the first real release must use a **different, higher version**, and
`manifest.json`, `package.json` and `versions.json` must all be bumped to it together.
They currently agree at `0.1.0`; keep them agreeing.

## Two possible first-release paths

These are alternatives, and the choice is a judgement call rather than a technical one.

### Path A — BRAT beta first (recommended)

Ship a pre-release, let testers install it through BRAT, then submit to the directory
once iOS is settled and real users have exercised it.

What it requires:

1. Bump the version to a beta semver, e.g. `0.2.0-beta.1`, in `manifest.json`,
   `package.json` and `versions.json`.
2. `npm run build`, then create a GitHub release whose **tag and title are both**
   `0.2.0-beta.1`, marked **pre-release**.
3. Attach `main.js`, `manifest.json`, `styles.css`.
4. Testers run **BRAT: Add a beta plugin for testing** and paste the repo URL.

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

## Pre-release checklist

Run through this before tagging anything.

- [ ] `npm run build` passes (typecheck + bundle).
- [ ] `npm test` passes.
- [ ] `manifest.json`, `package.json` and `versions.json` all carry the same new version.
- [ ] `versions.json` has an entry mapping the new version to its `minAppVersion`.
- [ ] **A real desktop acceptance run on the current bundle.** The bundle changed
      substantially after the last two-vault desktop run (buffer polyfill, batched
      staging, lazy zxcvbn). Desktop is smoke-tested but has not had a full two-vault
      run since — see the gap list in CLAUDE.md.
- [ ] Android smoke test on the current bundle.
- [ ] README status block matches reality (platforms, what is not built).
- [ ] Tag == manifest version, no `v` prefix.
- [ ] Release has `main.js`, `manifest.json`, `styles.css` attached as files.

## Cutting the release

```bash
npm run build
git add -A && git commit -m "Release <version>"
git tag <version>          # NO v prefix
git push && git push --tags
```

Then create the GitHub release against that tag, title it the same string, attach the
three files, and tick "pre-release" for a beta.
