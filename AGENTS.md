# Project guidance

`bbrs` syncs a local directory to Bitburner through the game's Remote API. See `README.md` for user-facing behavior and `docs/bitburner.md` for upstream protocol references.

## Architecture

- `cmd/bbrs`: CLI and JSON configuration, WebSocket server, connection lifecycle, and sync scheduling.
- `internal/bitburner`: Remote API protocol and client.
- `internal/syncer`: source scanning, include and ignore patterns, remote paths, sync operations, and persistent upload cache.
- `internal/watch`: filesystem watching and change batching. `internal/config` and `internal/logging` handle config loading and logging.

## Sync behavior

- Sync uploads and overwrites matching remote files without deleting remote files. Use fake Remote API clients and temporary directories for tests; do not connect tests to a real game or modify its files unless the user requests that validation.
- Full sync, incremental changes, reconnects, and the upload cache interact. When changing sync semantics, verify all affected paths, including local deletions, stale remote files, and destination and host boundaries.
- Preserve remote path validation and include/ignore filtering when changing file operations. The `.bbrs` directory and `.bbrs.json` file are excluded from syncing.
- Configuration uses JSON: optional `~/.config/bbrs.json`, then `<reporoot>/.bbrs.json` or explicit `-c`/`--config`, then CLI options. Logs and per-sync caches live under `~/.local/state/bbrs/` on all platforms. Environment variables are not configuration inputs.

## Development

- For Rust semantic navigation, references, diagnostics, and refactoring, use rust-analyzer through the MCP server when available; use `rust-src` when inspecting standard library definitions. Fall back to native tools when needed.
- For Rust changes, run `cargo fmt --all -- --check`, `cargo test --workspace`, and `cargo clippy --workspace --all-targets`; use `cargo fmt --all` to format changes. Run focused checks during development.
- Use `cargo audit` for dependency vulnerability checks when dependency changes or security review make it relevant; report unavailable or outdated advisory data rather than treating an incomplete scan as a pass.
- Go module: `github.com/rannday/bbrs`; the Go version is specified in `go.mod`.
- Run `go test ./...` and `go vet ./...` for Go changes; use `gofmt` on changed Go files. Run focused tests while developing.
- `make build`, `make install`, and `make release` inject `internal/version.Version`; release builds target Linux, Windows, and macOS on amd64 and arm64. The Makefile uses POSIX shell syntax.
- Keep `README.md` and CLI help consistent with changes to configuration, flags, sync behavior, and logging.
