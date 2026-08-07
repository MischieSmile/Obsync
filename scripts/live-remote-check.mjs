#!/usr/bin/env node
/**
 * Live-remote check for Obsync.
 *
 * Exercises the ONLY part of the sync cycle that unit tests cannot reach: the network
 * boundary. isomorphic-git speaks HTTP(S) only — there is no file:// transport — so a
 * bare repo on disk cannot stand in for a remote.
 *
 * It drives the REAL GitRepo (bundled from src/ on the fly) over a real filesystem
 * DataAdapter, so the fs adapter, branch resolution, commit and push paths are the
 * ones that ship.
 *
 *   GIT_URL=https://github.com/you/obsync-test.git \
 *   GIT_TOKEN=github_pat_xxx \
 *   node scripts/live-remote-check.mjs
 *
 * Flags:
 *   --cleanup   delete the remote branch and local scratch, then exit (rerunnable)
 *   --keep      leave the local scratch directory in place for inspection
 *
 * ALL output is redacted: the token and any URL userinfo are stripped from every
 * printed value, including nested error causes. The output is designed to be pasted
 * back into a chat.
 */

import { mkdtempSync, rmSync, mkdirSync, readdirSync, statSync, readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import * as git from "isomorphic-git";
import http from "isomorphic-git/http/web";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

const URL_ = process.env.GIT_URL?.trim();
const TOKEN = process.env.GIT_TOKEN?.trim();
const CLEANUP = process.argv.includes("--cleanup");
const KEEP = process.argv.includes("--keep");

if (!URL_ || !TOKEN) {
  console.error("Set GIT_URL and GIT_TOKEN.\n" +
    "  GIT_URL=https://github.com/you/obsync-test.git GIT_TOKEN=github_pat_xxx node scripts/live-remote-check.mjs");
  process.exit(2);
}
if (!/^https?:\/\//i.test(URL_)) {
  console.error("GIT_URL must be an HTTPS URL. SSH remotes are not supported.");
  process.exit(2);
}

// ---------------------------------------------------------------- reporting

let redactDeep, redactString;
const SECRETS = [TOKEN];

const results = [];
const line = (s = "") => console.log(s);
const heading = (s) => { line(); line(`── ${s} ${"─".repeat(Math.max(0, 62 - s.length))}`); };
const ok = (name, detail) => { results.push({ name, status: "PASS" }); line(`  PASS  ${name}${detail ? ` — ${detail}` : ""}`); };
const fail = (name, e) => {
  results.push({ name, status: "FAIL" });
  line(`  FAIL  ${name}`);
  line(indent(JSON.stringify(redactDeep(e, SECRETS), null, 2), 8));
};
const info = (s) => line(`        ${redactString(String(s), SECRETS)}`);
const indent = (text, n) => text.split("\n").map((l) => " ".repeat(n) + l).join("\n");

// ---------------------------------------------- filesystem DataAdapter

/** Obsidian's DataAdapter surface, backed by a real directory. */
function nodeAdapter(root) {
  const abs = (p) => join(root, p);
  return {
    async exists(p) { return existsSync(abs(p)); },
    async stat(p) {
      const full = abs(p);
      if (!existsSync(full)) return null;
      const st = statSync(full);
      return {
        type: st.isDirectory() ? "folder" : "file",
        ctime: st.ctimeMs, mtime: st.mtimeMs, size: st.size,
      };
    },
    async read(p) { return readFileSync(abs(p), "utf8"); },
    async readBinary(p) {
      const buf = readFileSync(abs(p));
      // Copy: Buffer views share a pool, and handing back .buffer would leak it.
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    async write(p, data) { writeFileSync(abs(p), data, "utf8"); },
    async writeBinary(p, data) { writeFileSync(abs(p), Buffer.from(new Uint8Array(data))); },
    async remove(p) { unlinkSync(abs(p)); },
    async mkdir(p) { mkdirSync(abs(p), { recursive: true }); },
    async rmdir(p, recursive) { rmSync(abs(p), { recursive: !!recursive, force: true }); },
    async list(p) {
      const full = abs(p);
      const files = [], folders = [];
      for (const name of readdirSync(full)) {
        const child = p ? `${p}/${name}` : name;
        (statSync(join(full, name)).isDirectory() ? folders : files).push(child);
      }
      return { files, folders };
    },
  };
}

// ------------------------------------------------------------ bundle src/

async function loadSource() {
  // Must live inside the project: Node resolves the bundle's external imports
  // (isomorphic-git, openpgp) by walking up to node_modules from the file itself.
  const dir = join(ROOT, "node_modules", ".cache", "obsync-live");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `entry-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `export * from "./src/git";\nexport * from "./src/redact";\nexport * from "./src/settings";`,
      resolveDir: ROOT,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    // Bundle only our own source. Bundling dependencies into ESM turns their internal
    // require() calls into a shim that throws at runtime.
    packages: "external",
    // The obsidian package ships types with no runtime entry, and settings.ts imports
    // its Setting class for the UI. Nothing we call touches it.
    alias: { obsidian: join(ROOT, "tests/obsidianStub.ts") },
    outfile: out,
    logLevel: "silent",
  });
  const loaded = await import(`file://${out}`);
  rmSync(out, { force: true });
  return loaded;
}

// ------------------------------------------------------------ auth probe

const AUTH_SHAPES = [
  { label: "{ username: token }", build: (t) => ({ username: t }) },
  { label: "{ username: 'x-access-token', password: token }", build: (t) => ({ username: "x-access-token", password: t }) },
  { label: "{ username: token, password: 'x-oauth-basic' }", build: (t) => ({ username: t, password: "x-oauth-basic" }) },
];

/** Try each shape against a read-only ref listing. Never writes anything. */
async function probeAuth() {
  heading("1. Auth shapes (read-only ref listing)");
  const working = [];

  for (const shape of AUTH_SHAPES) {
    try {
      const refs = await git.listServerRefs({
        http, url: URL_, onAuth: () => shape.build(TOKEN), symrefs: true, protocolVersion: 2,
      });
      working.push({ shape, refs });
      ok(shape.label, `${refs.length} ref(s)`);
    } catch (e) {
      fail(shape.label, e);
    }
  }

  if (working.length === 0) {
    line();
    line("  No auth shape worked. Check that the token has Contents: Read and write");
    line("  on this repository, and that the URL is the HTTPS clone URL.");
    return null;
  }
  return working[0];
}

/** What the server says its default branch is. */
function reportBranch(refs) {
  heading("2. Server-reported default branch");
  const head = refs.find((r) => r.ref === "HEAD");

  if (!head) {
    info("Server advertised no HEAD ref.");
    info("=> branchName() will fall back to the defaultBranch setting.");
    line(indent(JSON.stringify(redactDeep(refs, SECRETS), null, 2), 8));
    return null;
  }
  info(`HEAD -> ${head.target ?? "(no symref target advertised)"}`);
  info(`refs advertised: ${refs.length}`);
  for (const ref of refs) info(`  ${ref.ref}${ref.target ? ` -> ${ref.target}` : ""}`);

  const branch = head.target?.startsWith("refs/heads/") ? head.target.slice("refs/heads/".length) : null;
  if (branch) ok("symref resolution", `branch = "${branch}"`);
  else info("=> no usable symref; branchName() falls back to the setting.");
  return branch;
}

// ------------------------------------------------------------- scenarios

const PASSPHRASE_FREE_BLOB = () => Buffer.from(`obsync-live-check ${new Date().toISOString()}\n`);

function makeRepo(mod, dir, settings) {
  mkdirSync(dir, { recursive: true });
  return new mod.GitRepo(nodeAdapter(dir), () => settings);
}

function settingsFor(mod) {
  return { ...mod.DEFAULT_SETTINGS, repoUrl: URL_, authToken: TOKEN, deviceName: "live-check" };
}

async function run() {
  const mod = await loadSource();
  ({ redactDeep, redactString } = mod);

  const scratch = mkdtempSync(join(tmpdir(), "obsync-live-"));
  const settings = settingsFor(mod);

  line("Obsync live-remote check");
  info(`url: ${URL_}`);
  info(`scratch: ${scratch}`);

  const winner = await probeAuth();
  if (!winner) return finish(scratch);

  const branch = reportBranch(winner.refs);

  if (CLEANUP) {
    await cleanup(mod, scratch, settings, branch);
    return finish(scratch);
  }

  // ---- 3. Empty-remote error shape, captured BEFORE anything is pushed.
  heading("3. Fetch against the remote as-is (empty-repo error shape)");
  const deviceA = makeRepo(mod, join(scratch, "deviceA"), settings);
  try {
    await deviceA.ensureCloned();
    const { remoteOid } = await deviceA.fetchRemote();
    if (remoteOid === null) {
      ok("fetch handled a remote with no commits", "remoteOid = null");
      info("Against GitHub this succeeds rather than throwing. Re-check on any other");
      info("host: a server that DOES throw here exercises the remoteHasNoRefs() path.");
    } else {
      ok("fetch found existing commits", `remoteOid = ${remoteOid.slice(0, 8)}`);
      info("NOTE: repo is not empty, so the empty-repo path was NOT exercised and the");
      info("isEmptyRemote() verdict is unavailable. That path needs a repo with no");
      info("commits at all — --cleanup cannot produce one (see CLAUDE.md).");
    }
    info(`branchName() resolved: "${await deviceA.branchName()}"`);
  } catch (e) {
    fail("fetch against empty remote — isEmptyRemote() did not catch this", e);
    info("^ paste this: the regex in git.ts needs to match this error exactly.");
  }

  // ---- 4. Push. Converge onto the remote first, exactly as the sync cycle does,
  // so this works whether or not the repo already has commits.
  heading("4. Push (creates the branch when the repo is empty)");
  let firstOid = null;
  try {
    await deviceA.fastForwardIfPossible();
    await deviceA.writeWorkingFile(".vault-key.gpg", PASSPHRASE_FREE_BLOB());
    await deviceA.writeWorkingFile("Notes/live-check.md.gpg", PASSPHRASE_FREE_BLOB());
    firstOid = await deviceA.commitAll("live-check: first push");
    await deviceA.push();
    ok("push", `commit ${String(firstOid).slice(0, 8)}`);
  } catch (e) {
    fail("first push", e);
    return finish(scratch, KEEP);
  }

  // ---- 5. Second device sees it.
  heading("5. Second device fetches and reads the blobs");
  const deviceB = makeRepo(mod, join(scratch, "deviceB"), { ...settings, deviceName: "live-check-B" });
  try {
    await deviceB.ensureCloned();
    const { remoteOid } = await deviceB.fetchRemote();
    if (!remoteOid) throw new Error("fetch returned no remote oid after a successful push");
    const ff = await deviceB.fastForwardIfPossible();
    const keyBlob = await deviceB.readBlobIfPresent(".vault-key.gpg", remoteOid);
    ok("second device fetch", `fast-forward=${ff}, key blob ${keyBlob ? `${keyBlob.length} bytes` : "MISSING"}`);
    if (!keyBlob) info("^ the vault key was not readable from the remote tip.");
  } catch (e) {
    fail("second device fetch", e);
  }

  // ---- 6. Non-fast-forward rejection, then recovery.
  heading("6. Non-fast-forward rejection and recovery");
  try {
    await deviceA.writeWorkingFile("Notes/from-a.md.gpg", PASSPHRASE_FREE_BLOB());
    await deviceA.commitAll("live-check: A moves ahead");
    await deviceA.push();
    info("device A pushed a second commit");

    // B still sits on the old tip and commits on top of it: this MUST be rejected.
    await deviceB.writeWorkingFile("Notes/from-b.md.gpg", PASSPHRASE_FREE_BLOB());
    await deviceB.commitAll("live-check: B diverges");
    let rejected = false;
    try {
      await deviceB.push();
    } catch (e) {
      rejected = true;
      ok("stale push was rejected", "as expected");
      info(`rejection message: ${redactString(String(e?.message ?? e), SECRETS)}`);
    }
    if (!rejected) fail("stale push was ACCEPTED — this would silently lose device A's commit", new Error("push succeeded when it should have been rejected"));

    // Recovery is what the sync cycle does: fetch, converge, push.
    const { remoteOid } = await deviceB.fetchRemote();
    await deviceB.resetTo(remoteOid);
    await deviceB.writeWorkingFile("Notes/from-b.md.gpg", PASSPHRASE_FREE_BLOB());
    const recovered = await deviceB.commitAll("live-check: B after converging");
    await deviceB.push();
    ok("recovery after rejection", `commit ${String(recovered).slice(0, 8)}`);
  } catch (e) {
    fail("non-fast-forward handling", e);
  }

  // ---- 7. History rewrite (compact / future rekey) and the recovery signal.
  heading("7. Rewritten history: force-pushed root commit, and what device A sees");
  try {
    const beforeRewrite = await deviceA.headOid();

    // Device B compacts: one root commit holding the current tree, force-pushed.
    await deviceB.fetchRemote();
    await deviceB.fastForwardIfPossible();
    const root = await deviceB.squashAllHistory(`compact ${new Date().toISOString()} [live-check-B]`);
    ok("device B squashed and force-pushed", `root commit ${root.slice(0, 8)}`);

    // The question that decides whether recovery can even begin: does fetch deliver a
    // non-fast-forward tracking ref, or refuse? (Answered locally against
    // git-http-backend too, but this is the real server.)
    const { remoteOid } = await deviceA.fetchRemote();
    if (remoteOid === root) {
      ok("device A fetched the rewritten head", `tracking ref moved to ${root.slice(0, 8)}`);
    } else {
      fail(
        "device A did NOT receive the rewritten head",
        new Error(`expected ${root.slice(0, 8)}, tracking ref is ${String(remoteOid).slice(0, 8)}`)
      );
      info("Recovery can never start if fetch does not deliver the new head.");
      info("Fix belongs in GitRepo.fetchRemote, not in the merge logic.");
    }

    // And that the engine's structural discriminator fires: no shared ancestry.
    if (beforeRewrite && remoteOid) {
      const base = await deviceA.findMergeBase(beforeRewrite, remoteOid);
      if (base === null) {
        ok("rewrite is detectable", "no merge base with the pre-rewrite head, as the engine expects");
      } else {
        fail("rewrite NOT detectable", new Error(`unexpected merge base ${base.slice(0, 8)}`));
        info("syncEngine classifies a rewrite by findMergeBase() === null; that test just failed.");
      }
    }
    info("NOTE: the remote is now a single root commit. That is a valid resting state,");
    info("and --cleanup still works from here.");
  } catch (e) {
    fail("history rewrite scenario", e);
  }

  heading("Summary");
  for (const r of results) line(`  ${r.status.padEnd(5)} ${r.name}`);
  const failed = results.filter((r) => r.status === "FAIL").length;
  line();
  line(failed === 0
    ? "  All checks passed. Re-run with --cleanup to reset the remote."
    : `  ${failed} check(s) failed. Paste this whole output back — it is redacted.`);

  finish(scratch, KEEP);
}

async function cleanup(mod, scratch, settings, branch) {
  heading("Cleanup: resetting the remote to an empty tree");
  const repo = makeRepo(mod, join(scratch, "cleanup"), settings);
  try {
    await repo.ensureCloned();
    const { remoteOid } = await repo.fetchRemote();
    if (!remoteOid) {
      ok("nothing to clean", "remote has no commits");
      return;
    }
    await repo.fastForwardIfPossible();

    // A git server refuses to delete the branch its HEAD points at, so the remote
    // cannot be returned to "no commits". Emptying the tree is the next best thing
    // and is what makes the script rerunnable.
    for (const path of await repo.listTrackedFiles()) await repo.deleteWorkingFile(path);
    const oid = await repo.commitAll("live-check: reset");
    await repo.push(true);

    ok("remote reset to an empty tree", oid ? `commit ${oid.slice(0, 8)}` : "already empty");
    info(`branch "${branch ?? (await repo.branchName())}" still exists, with no files in it.`);
    info("The step-3 empty-repo path only ever happens once per repository.");
    info("To exercise it again, delete and recreate the repository.");
  } catch (e) {
    fail("cleanup", e);
  }
}

function finish(scratch, keep = false) {
  if (keep) {
    line();
    line(`  Scratch kept at ${scratch}`);
  } else {
    rmSync(scratch, { recursive: true, force: true });
  }
}

run().catch((e) => {
  line();
  line("Unexpected failure:");
  line(JSON.stringify(redactDeep ? redactDeep(e, SECRETS) : String(e?.message ?? e), null, 2));
  process.exit(1);
});
