#!/usr/bin/env node
/**
 * A second device, for on-device test sessions.
 *
 * Drives the REAL `GitRepo` and `src/crypto` over a filesystem DataAdapter, so the
 * shadow repo, branch resolution, staging, commit, push and the encryption format are
 * the ones that ship. It is deliberately NOT a sync engine: it has no hash index, no
 * base snapshots and no merge path. Its whole job is to put ciphertext on the remote,
 * and to read back what the device under test pushed, so the device's own reporting is
 * never the thing being trusted.
 *
 * The previous device sessions used a throwaway version of this that was never
 * committed, so every session rebuilt it. This one lives in the repo.
 *
 *   GIT_URL=https://github.com/you/vault.git GIT_TOKEN=github_pat_xxx \
 *   OBSYNC_PASSPHRASE='...' node scripts/peer-device.mjs <command> [args]
 *
 * Commands:
 *   init                      create the vault key and push the first commit
 *   put <path> <text>         encrypt a note, commit and push it
 *   putfile <path> <file>     same, but the content comes from a file (binary-safe)
 *   get <path>                fetch and decrypt a note, print it
 *   getfile <path> <out>      same, written to a file (binary-safe)
 *   ls                        list tracked paths at the remote tip
 *   tip                       the remote tip commit (oid, author, message)
 *   rm <path>                 delete a note, commit and push
 *   state                     branch, remote tip, local head, tracked count
 *
 * `--dir <path>` reuses a scratch directory across invocations, which keeps the shadow
 * repo warm; otherwise a temp dir is created and removed.
 *
 * All output is redacted through src/redact.
 */

import { mkdtempSync, rmSync, mkdirSync, readdirSync, statSync, readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

const URL_ = process.env.GIT_URL?.trim();
const TOKEN = process.env.GIT_TOKEN?.trim();
const PASSPHRASE = process.env.OBSYNC_PASSPHRASE;
/** Alternative to the passphrase: the OBSY1- string, which IS the vault key. */
const RECOVERY_KEY = process.env.OBSYNC_RECOVERY_KEY?.trim();
const DEVICE = process.env.OBSYNC_DEVICE?.trim() || "peer";

const argv = process.argv.slice(2);
const dirIdx = argv.indexOf("--dir");
const SCRATCH_DIR = dirIdx > -1 ? argv[dirIdx + 1] : null;
const args = argv.filter((a, i) => i !== dirIdx && i !== dirIdx + 1);
const command = args[0];

if (!URL_ || !TOKEN || !command) {
  console.error("Set GIT_URL and GIT_TOKEN and pass a command. See the header of this file.");
  process.exit(2);
}

// ---------------------------------------------------------------- fs adapter

function nodeAdapter(root) {
  const abs = (p) => join(root, p);
  return {
    async exists(p) { return existsSync(abs(p)); },
    async stat(p) {
      const full = abs(p);
      if (!existsSync(full)) return null;
      const st = statSync(full);
      return { type: st.isDirectory() ? "folder" : "file", ctime: st.ctimeMs, mtime: st.mtimeMs, size: st.size };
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
  const dir = join(ROOT, "node_modules", ".cache", "obsync-peer");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `entry-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `export * from "./src/git";\nexport * from "./src/crypto";\nexport * from "./src/recoveryKey";\nexport * from "./src/redact";\nexport * from "./src/settings";`,
      resolveDir: ROOT,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    // Bundling CJS deps into ESM turns their internal require() into a throwing shim.
    packages: "external",
    alias: { obsidian: join(ROOT, "tests/obsidianStub.ts") },
    outfile: out,
    logLevel: "silent",
  });
  const loaded = await import(`file://${out}`);
  rmSync(out, { force: true });
  return loaded;
}

// ---------------------------------------------------------------- helpers

const CIPHER_SUFFIX = ".gpg";
const repoPath = (p) => (p.endsWith(CIPHER_SUFFIX) ? p : p + CIPHER_SUFFIX);

/** Fetch, then land on the remote tip so a push can fast-forward. */
async function syncDown(repo) {
  await repo.ensureCloned();
  const { remoteOid } = await repo.fetchRemote();
  if (remoteOid) {
    const ff = await repo.fastForwardIfPossible();
    if (!ff) await repo.resetTo(remoteOid);
  }
  return remoteOid;
}

/**
 * Unwrap the master key, minting one if the repo has none yet.
 *
 * A recovery key short-circuits the unwrap entirely: it IS the vault key, so there is
 * nothing to derive. That is also why it cannot be validated here — see the note in
 * CLAUDE.md — so a wrong one surfaces as a decryption failure downstream.
 */
async function openVault(mod, repo, { allowMint = false } = {}) {
  if (RECOVERY_KEY) {
    const parsed = await mod.parseRecoveryKey(RECOVERY_KEY);
    if (parsed.kind !== "ok") throw new Error(`recovery key rejected: ${parsed.kind}`);
    return { data: parsed.key };
  }
  if (PASSPHRASE === undefined) {
    console.error("Set OBSYNC_PASSPHRASE or OBSYNC_RECOVERY_KEY.");
    process.exit(2);
  }
  const store = repo.vaultKeyStore();
  const blob = await store.read();
  if (blob) return await mod.unwrapMasterKey(blob, PASSPHRASE);
  if (!allowMint) throw new Error("no .vault-key.gpg on the remote; run `init` first");
  const key = mod.generateMasterKey();
  await store.write(await mod.wrapMasterKey(key, PASSPHRASE));
  return key;
}

async function commitAndPush(repo, message, paths) {
  const oid = await repo.commitAll(message, paths);
  if (!oid) return { oid: null, pushed: false };
  await repo.push();
  return { oid, pushed: true };
}

// ---------------------------------------------------------------- commands

async function main() {
  const mod = await loadSource();
  const { redactString } = mod;
  const scratch = SCRATCH_DIR ?? mkdtempSync(join(tmpdir(), "obsync-peer-"));
  mkdirSync(scratch, { recursive: true });

  const settings = {
    ...mod.DEFAULT_SETTINGS,
    repoUrl: URL_,
    authToken: TOKEN,
    deviceName: DEVICE,
  };
  const repo = new mod.GitRepo(nodeAdapter(scratch), () => settings);

  const say = (o) => console.log(redactString(typeof o === "string" ? o : JSON.stringify(o, null, 2), [TOKEN]));

  try {
    switch (command) {
      case "init": {
        await syncDown(repo);
        const key = await openVault(mod, repo, { allowMint: true });
        const res = await commitAndPush(repo, `init [${DEVICE}]`, [mod.VAULT_KEY_PATH]);
        say({ command, branch: await repo.branchName(), commit: res.oid, pushed: res.pushed, keyBytes: key.data.length });
        break;
      }

      case "put":
      case "putfile": {
        const path = args[1];
        if (!path) throw new Error("usage: put <path> <text> | putfile <path> <file>");
        const bytes =
          command === "put"
            ? new TextEncoder().encode(args.slice(2).join(" "))
            : new Uint8Array(readFileSync(args[2]));
        await syncDown(repo);
        const key = await openVault(mod, repo, { allowMint: true });
        const rp = repoPath(path);
        await repo.writeWorkingFile(rp, await mod.encryptBytes(bytes, key));
        const res = await commitAndPush(repo, `sync ${new Date().toISOString()} (1 changed, 0 deleted) [${DEVICE}]`, [rp, mod.VAULT_KEY_PATH]);
        say({ command, path: rp, plaintextBytes: bytes.length, commit: res.oid, pushed: res.pushed });
        break;
      }

      case "get":
      case "getfile": {
        const path = args[1];
        if (!path) throw new Error("usage: get <path> | getfile <path> <out>");
        const remoteOid = await syncDown(repo);
        const key = await openVault(mod, repo);
        const blob = await repo.readBlobIfPresent(repoPath(path), remoteOid ?? "HEAD");
        if (!blob) throw new Error(`no blob at ${repoPath(path)}`);
        const plain = await mod.decryptBytes(blob, key);
        if (command === "getfile") {
          writeFileSync(args[2], Buffer.from(plain));
          say({ command, path: repoPath(path), bytes: plain.length, out: args[2] });
        } else {
          process.stdout.write(new TextDecoder().decode(plain));
        }
        break;
      }

      case "rm": {
        const path = args[1];
        if (!path) throw new Error("usage: rm <path>");
        await syncDown(repo);
        const rp = repoPath(path);
        await repo.deleteWorkingFile(rp);
        const res = await commitAndPush(repo, `sync ${new Date().toISOString()} (0 changed, 1 deleted) [${DEVICE}]`, [rp, mod.VAULT_KEY_PATH]);
        say({ command, path: rp, commit: res.oid, pushed: res.pushed });
        break;
      }

      case "ls": {
        const remoteOid = await syncDown(repo);
        const files = await repo.listTrackedFiles(remoteOid ?? "HEAD");
        say({ command, remoteOid, count: files.length, files: files.slice(0, 400) });
        break;
      }

      case "tip": {
        // Just the tip. Walking history is deliberately left to the GitHub REST API:
        // the whole point of this harness is that the client's own account of the
        // remote is not the thing being trusted.
        const remoteOid = await syncDown(repo);
        if (!remoteOid) throw new Error("remote advertises no refs");
        say({
          command,
          oid: remoteOid,
          author: await repo.commitAuthorName(remoteOid),
          message: (await repo.commitMessage(remoteOid))?.trim(),
        });
        break;
      }

      case "state": {
        const remoteOid = await syncDown(repo);
        say({
          command,
          branch: await repo.branchName(),
          remoteOid,
          localHead: await repo.headOid(),
          tracked: remoteOid ? (await repo.listTrackedFiles(remoteOid)).length : 0,
        });
        break;
      }

      default:
        throw new Error(`unknown command: ${command}`);
    }
  } finally {
    if (!SCRATCH_DIR) rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((e) => {
  const msg = e?.message ?? String(e);
  console.error("PEER FAILED:", (TOKEN ? msg.split(TOKEN).join("<token>") : msg));
  process.exit(1);
});
