# Project guidance

`bbrs` syncs a local directory to Bitburner through the game's Remote API. See `README.md` for user-facing behavior and `docs/bitburner.md` for upstream protocol references.

## Architecture

- `crates/bbrs`: CLI application, WebSocket server, connection lifecycle, filesystem watching, sync scheduling, and logging.
- `crates/bitburner-protocol`: Remote API protocol and client.
- `crates/bbrs-sync`: source scanning, include and ignore patterns, remote paths, sync operations, and persistent upload cache.
- `crates/bbrs-config`: CLI parsing and TOML configuration loading.

## Sync behavior

- Sync uploads and overwrites matching remote files without deleting remote files. Use fake Remote API clients and temporary directories for tests; do not connect tests to a real game or modify its files unless the user requests that validation.
- Full sync, incremental changes, reconnects, and the upload cache interact. When changing sync semantics, verify all affected paths, including local deletions, stale remote files, and destination and host boundaries.
- Preserve remote path validation and include/ignore filtering when changing file operations. The `.bbrs` directory and `.bbrs.json` and `.bbrs.toml` files are excluded from syncing.
- Configuration uses TOML: optional `~/.config/bbrs.toml`, then `<reporoot>/.bbrs.toml` or explicit `-c`/`--config`, then CLI options. Logs and per-sync caches live under `~/.local/state/bbrs/` on all platforms. Environment variables are not configuration inputs.

## Development

- For Rust semantic navigation, references, diagnostics, and refactoring, use rust-analyzer through the MCP server when available; use `rust-src` when inspecting standard library definitions. Fall back to native tools when needed.
- For Rust changes, run `cargo fmt --all -- --check`, `cargo test --workspace`, and `cargo clippy --workspace --all-targets`; use `cargo fmt --all` to format changes. Run focused checks during development.
- Use `cargo audit` for dependency vulnerability checks when dependency changes or security review make it relevant; report unavailable or outdated advisory data rather than treating an incomplete scan as a pass.
- The executable version comes from `crates/bbrs/Cargo.toml`. Build with `cargo build -p bbrs` or install the local checkout with `cargo install --path crates/bbrs --locked`.
- Keep `README.md` and CLI help consistent with changes to configuration, flags, sync behavior, and logging.
