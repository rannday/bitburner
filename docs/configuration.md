# Configuration and sync reference

## Configuration files

`bbrs` reads `~/.config/bbrs.toml` when present on Linux, Windows, and macOS. It then reads `<reporoot>/.bbrs.toml` as a project override. The repository is the nearest ancestor containing `.git`; if none exists, the source directory is used. The CLI `--source`, or otherwise the user config source, determines which project file to load. If neither specifies a source, the current directory determines the project.

Use `--config` (or `-c`) to select a TOML file instead of the project override. The explicit file must exist. Precedence is defaults, user config, project or explicit config, then CLI options. Relative paths are resolved from the current working directory. CLI `--include` or `--ignore` replaces the configured list; built-in patterns still apply. Environment variables are not read as configuration. Unknown settings and invalid TOML cause an error. Existing JSON configuration is not loaded; convert it to TOML manually.

| TOML setting | CLI option | Purpose and default |
| --- | --- | --- |
| `source` | `-s`, `--source` | Local source directory; required through the CLI or a configuration file. |
| `destination` | `-d`, `--destination` | Relative directory in Bitburner; `bbrs` by default. |
| `target` | `-t`, `--target` | Bitburner host; `home` by default. |
| `listen` | `-l`, `--listen` | Address for the Remote API server; `127.0.0.1` by default. |
| `port` | `-p`, `--port` | Server port; `12525` by default. |
| `include` | `--include` | Additional filename patterns. |
| `ignore` | `--ignore` | Additional filename or directory patterns. |
| `verbose` | `--verbose` | Enable debug logging; `false` by default. |

`--version` (or `-v`) prints the version, and `--help` (or `-h`) lists options.

Example:

```toml
source = "./src"
listen = "127.0.0.1"
port = 12525
destination = "scripts"
target = "home"
include = ["*.txt", "*.ns"]
ignore = ["vendor", "tmp", "*.map"]
verbose = false
```

## File selection

`*.js` and `*.ts` are included by default. `*.d.ts` files are always excluded. Additional includes extend the defaults. The default ignored paths are `.bbrs`, `.bbrs.json`, `.bbrs.toml`, `.git`, `target`, `node_modules`, `dist`, `build`, `.zed`, `.vscode`, `.idea`, `coverage`, `tmp`, and `temp`. Additional ignores extend this set.

Patterns support `*`, `?`, character classes, and escapes against slash-normalized relative paths and base names. Ignore matching is case-insensitive. Both options accept comma-separated patterns:

```sh
bbrs --source ./src --include '*.txt,*.ns,*.script'
bbrs --source ./src --ignore 'vendor,tmp,*.map'
```

## Sync and cache

On connection, `bbrs` performs a full sync; it then watches for local changes and uses incremental sync when possible. It uploads matching files and overwrites matching remote files. It never deletes remote files. Individual upload failures are logged and counted without stopping other files from syncing.

Remote paths must be relative, without Windows drive prefixes or `..` components; file paths must also be nonempty. The upload cache under `~/.local/state/bbrs/cache/` is separated by source, target, and destination and persists across restarts and is updated after successful uploads and when local files are removed. The old source-local cache is not migrated. Unchanged files can be skipped when remote metadata still contains them; a remotely deleted file is uploaded again.

## Logging

Logs go to the terminal and `~/.local/state/bbrs/logs/`; missing directories are created. If file logging cannot be opened, `bbrs` warns and continues with terminal logging. Files are named `bbrs_log_<timestamp>.log` and rotate at 10 MiB with up to five backups.

With `--verbose`, debug logs include connection IDs, peer addresses, handshake and session lifecycle events, and Remote API method names. Request contents and file contents are not logged.
