// esbuild `inject` target: supplies a global `Buffer` to the bundle.
//
// Bundling the `buffer` package fixes bare `require("buffer")` calls, but
// isomorphic-git also references `Buffer` as a FREE GLOBAL in ~58 places — most
// notably calculateBasicAuthHeader(), which builds the HTTP Basic auth header and
// therefore runs on every authenticated git request. Desktop Obsidian is Electron
// with Node integration so the global exists there; the Android WebView has no
// global Buffer and the sync dies with `ReferenceError: Buffer is not defined`
// before the request is sent.
//
// esbuild rewrites free `Buffer` references to this export.
import { Buffer } from "buffer";

export { Buffer };
