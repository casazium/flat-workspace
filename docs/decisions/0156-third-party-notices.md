# 0156: Every build carries the licenses of the work by others in it

- Status: accepted
- Date: 2026-12-25
- Evidence: `apps/web/src/notices/`, `licenses.txt` in `dist`, `dist/check`, `dist-site` and `dist-site/check`
- Follows: [0010](0010-unicode-data.md), which asked for the Unicode notice to be here once there was a place for it

## Context

What we send to browsers holds about 30 libraries in the app and 65 in the import check. Their licenses (MIT, BSD, ISC, Apache-2.0) let us use them if their notices go along with copies. Bundling dropped nearly all of them, and nothing listed the libraries. Our license audit checks which licenses come in, not what goes out.

## Decision

1. **The build writes `licenses.txt` from the files that went into it,** not from a list of dependencies, which would name what isn't shipped and miss what is. It covers web workers, which Vite builds on their own, `.wasm` files, and the bundler's own helpers.
2. **A library without a license file stops the build,** and so does code whose owner the build can't tell. One library today has none: `format` names the MIT license and its owner in its code, so its text is kept in `src/notices/packed/`.
3. **Libraries packed inside another package's files are listed by hand,** in `src/notices/packed.ts`: five in PowerSync's websocket file, and, in its database files, SQLite, the encryption version's parts (we never load it, but we serve it), PowerSync's own core with its notice, Emscripten's parts and the Rust libraries. The list is tied to the version it was checked for, so upgrading that package stops the build until someone checks again.
4. **A plain text file,** linked as "Open-source licenses" from the sign-in and legal pages, the import check and the public site's foot. It isn't among the files kept for use offline, so it costs visitors nothing until they open it.
5. **No new dependency.** Existing plugins would have needed the same hand-made list, and don't see into Vite's workers without extra work.

## What the list showed

Two Rust libraries inside PowerSync's database files, `const_format` and `konst`, are under the Zlib license. It is permissive and asks for no notice in a built program, but it isn't on our allowed list, and the license audit can't see into a `.wasm` file. They come with PowerSync, which was chosen in [0017](0017-powersync-web-client.md). We accept them there; Zlib isn't added to the allowed list for anything else.

## Limits

- The Rust libraries come from PowerSync's published lock file for the version wa-sqlite names, not from reading the `.wasm`. Emscripten's exact version isn't published, so none is given.
- Two pieces of the database files have no license statement we could find: `extension-functions.c`, from SQLite's own site, and the project PowerSync's `sqlite_nostd` was forked from. PowerSync publishes its fork under Apache-2.0, and we rely on that.
- The server's images aren't covered. They run on our own server and we give them to nobody. They hold `node_modules` as installed, which has most libraries' license files but not all: `format` has none, and `@modelcontextprotocol/server` has others packed inside that it doesn't list. This has to be settled before anyone else is given an image.
