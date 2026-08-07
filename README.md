# Obsync (work in progress)

Passphrase-encrypted Git sync for Obsidian. See CLAUDE.md for the full design spec.

## Dev quickstart
1. `npm install`
2. `npm run dev` (watches and bundles to main.js)
3. Symlink or copy this folder into `<vault>/.obsidian/plugins/obsync/`
   and enable it in Obsidian → Community plugins.

## Security note
Note contents are encrypted before pushing; filenames and folder structure are not (v1).
