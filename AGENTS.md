# rls

Tauri + Vue + TypeScript app (bun). Run with `./go`.

## Verification

- All gates + dashboard data: `Notes/ruby-repl/run-checks.sh` (writes `Notes/ruby-repl/results.json`; view `Notes/ruby-repl/index.html` via `python3 -m http.server` in that dir).
- Type-check: `bunx vue-tsc --noEmit`
- TS unit tests (bun:test, outside tsconfig include): `bun test tests/`
- Oracle type-check (also outside tsconfig include): `bunx tsc --ignoreConfig --noEmit --strict --target ES2020 --module ESNext --moduleResolution bundler --skipLibCheck --allowImportingTsExtensions tests/console-output.oracle.ts`
- Oracle lint: `bunx eslint -c eslint.oracle.config.mjs tests/console-output.oracle.ts src/console.ts`
- Oracle gap check: `bunx oracle-gaps --package . --source src/console.ts --config vitest.oracle.config.ts --seed 20261211`
- Ruby session tests (real ruby): `cd src-tauri && cargo test --test ruby_session`
- Rust unit tests: `cd src-tauri && cargo test --lib`
- On a fresh Linux box `rustup default stable` may be needed before `cargo` works. In this Linux sandbox the stable toolchain is under `/opt/rustup`, but non-login shells do not load `/etc/profile.d/sbx-v3-rust.sh`; use `RUSTUP_HOME=/opt/rustup` and a writable `CARGO_HOME` outside the repo (for example `/tmp/rls-cargo-home`, since `/opt/cargo` is root-owned) when running cargo.
- If `/tmp/rls-sysroot` is missing in this Linux sandbox, recreate it by downloading the package closure from `apt-get -s install --no-install-recommends libwebkit2gtk-4.1-dev libgtk-3-dev libglib2.0-dev pkg-config` with `apt-get download` and extracting each `.deb` into `/tmp/rls-sysroot`; otherwise the GTK/WebKit `pkg-config` checks fail.

## Ruby console

- `src-tauri/ruby/driver.rb` is embedded in the app and runs user code; `src-tauri/src/ruby.rs` owns the process (control socket + nonce markers on stdout/stderr for ordering).
- `src/console.ts` is the pure console state machine; `src/components/RubyConsole.vue` renders it.
- Ruby binary: `RLS_RUBY` env var, else `ruby` on PATH.
- Kanzo: this project uses only the `ruby-like-smalltalk` project on the kanzo board. Always pass `project: "ruby-like-smalltalk"` and never list, take, or modify tasks in any other project on that server.
