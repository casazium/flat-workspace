import { readFileSync } from "node:fs";

/**
 * Libraries packed inside a package's own files, where a build can't see them (decision 0156). Looked up by hand for the
 * version named: `websockets.mjs.map` in @powersync/shared-internals lists its sources, and wa-sqlite's Makefile and
 * acknowledgments, the sources of SQLite3 Multiple Ciphers and PowerSync's Cargo.lock say what is compiled into its
 * .wasm files. A build with another version of the host stops until
 * this list has been checked against it.
 *
 * Only what ends up in the file: Rust's build-time crates (macros, `syn`) aren't in it, nor crates whose features are off.
 */
export type Packed = { host: string; version: string; parts: readonly Part[] };
export type Part = { name: string; version?: string; license: string; file: string };

export const PACKED: readonly Packed[] = [
  {
    host: "@powersync/shared-internals",
    version: "1.6.1",
    parts: [
      { name: "base64-js", version: "1.5.1", license: "MIT", file: "base64-js.txt" },
      { name: "buffer", version: "6.0.3", license: "MIT", file: "buffer.txt" },
      { name: "ieee754", version: "1.2.1", license: "BSD-3-Clause", file: "ieee754.txt" },
      { name: "rsocket-core", version: "1.0.0-alpha.3", license: "Apache-2.0", file: "rsocket.txt" },
      { name: "rsocket-websocket-client", version: "1.0.0-alpha.3", license: "Apache-2.0", file: "rsocket.txt" },
    ],
  },
  {
    host: "@journeyapps/wa-sqlite",
    version: "2.0.10",
    parts: [
      { name: "SQLite", version: "3.53.0", license: "Public domain", file: "sqlite.txt" },
      { name: "SQLite3 Multiple Ciphers", version: "2.3.3", license: "MIT", file: "sqlite3-multiple-ciphers.txt" },
      { name: "sha2, in SQLite3 Multiple Ciphers", license: "BSD-3-Clause", file: "sha2.txt" },
      { name: "libaegis, in SQLite3 Multiple Ciphers", license: "MIT", file: "libaegis.txt" },
      { name: "PowerSync SQLite core", version: "0.5.4", license: "Apache-2.0", file: "powersync-sqlite-core.txt" },
      { name: "sqlite-wasm", license: "MIT", file: "sqlite-wasm.txt" },
      { name: "Emscripten", license: "MIT", file: "emscripten.txt" },
      { name: "musl", license: "MIT", file: "musl.txt" },
      { name: "Rust standard library", license: "MIT", file: "rust.txt" },
      { name: "bytes (Rust)", version: "1.12.1", license: "MIT", file: "bytes.txt" },
      { name: "const_format (Rust)", version: "0.2.36", license: "Zlib", file: "const-format.txt" },
      { name: "konst (Rust)", version: "0.2.20", license: "Zlib", file: "konst.txt" },
      { name: "itoa (Rust)", version: "1.0.18", license: "MIT", file: "mit-no-names.txt" },
      { name: "memchr (Rust)", version: "2.8.3", license: "MIT", file: "memchr.txt" },
      { name: "num-traits (Rust)", version: "0.2.19", license: "MIT", file: "num-traits.txt" },
      { name: "rustc-hash (Rust)", version: "2.1.3", license: "MIT", file: "mit-no-names.txt" },
      { name: "serde (Rust)", version: "1.0.229", license: "MIT", file: "mit-no-names.txt" },
      { name: "serde_json (Rust)", version: "1.0.151", license: "MIT", file: "mit-no-names.txt" },
      { name: "serde_with (Rust)", version: "3.22.0", license: "MIT", file: "serde-with.txt" },
      { name: "thiserror (Rust)", version: "2.0.20", license: "MIT", file: "mit-no-names.txt" },
      { name: "uuid (Rust)", version: "1.24.0", license: "MIT", file: "uuid.txt" },
      { name: "zmij (Rust)", version: "1.0.23", license: "MIT", file: "mit-no-names.txt" },
    ],
  },
];

/**
 * Packages that say what their license is but don't bring its text, by name and version. `format` names the MIT license
 * and its owner at the top of format.js.
 */
export const WITHOUT_FILE: Readonly<Record<string, Omit<Part, "name" | "version">>> = {
  "format 0.2.2": { license: "MIT", file: "format.txt" },
};

export const packedText = (file: string): string => readFileSync(new URL(`./packed/${file}`, import.meta.url), "utf8");
