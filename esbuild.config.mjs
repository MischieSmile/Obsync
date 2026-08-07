import esbuild from "esbuild";
import process from "process";
import builtins from "builtin-modules";

const prod = process.argv[2] === "production";

// `buffer` must be BUNDLED, not external. isomorphic-git pulls in sha.js ->
// safe-buffer, which does a bare require("buffer"). Desktop Obsidian is Electron
// with Node integration so that resolves there, but the Android WebView has no
// `require` at all and the plugin dies at load with MODULE_NOT_FOUND: buffer.
// There is no global Buffer on mobile either, so a real polyfill is required.
const external = ["obsidian", "electron", ...builtins.filter((m) => m !== "buffer")];

const ctx = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external,
  format: "cjs",
  target: "es2020",
  platform: "browser",
  // The polyfill and some CJS deps reference `global`, which is undefined in the
  // mobile WebView.
  define: { global: "globalThis" },
  // isomorphic-git also uses `Buffer` as a free global (calculateBasicAuthHeader
  // runs on every authenticated request). See scripts/buffer-shim.mjs.
  inject: ["scripts/buffer-shim.mjs"],
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  outfile: "main.js",
});

if (prod) {
  await ctx.rebuild();
  process.exit(0);
} else {
  await ctx.watch();
}
