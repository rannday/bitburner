# bbrs

`bbrs` syncs a local directory to Bitburner using the game's Remote API. It watches for local changes and syncs them while the game is connected.

`bbrs` uploads matching files and overwrites their remote copies. It never deletes remote files.

## Install

Install Rust and Cargo, then install from GitHub:

```sh
cargo install --git https://github.com/rannday/bitburner.git --locked bbrs
```

The GitHub command installs from the repository's default branch. Add `--branch <name>` to install from another branch. To install the current local checkout instead, run from the repository root:

```sh
cargo install --path crates/bbrs --locked
```

Ensure Cargo's binary directory (normally `~/.cargo/bin`, or `%USERPROFILE%\.cargo\bin` on Windows) is on your PATH. Run `bbrs --help` to verify the installation.

## Connect and sync

1. Start `bbrs`, giving it the local directory to sync:

   ```sh
   bbrs --source ./src
   ```

2. In Bitburner, open **Options → Remote API**, set the host to `127.0.0.1` and the port to `12525`, then connect.

3. Keep `bbrs` running while you edit. It syncs on connection and watches for changes. Stop it with Ctrl+C.

By default, files go to `bbrs` on the `home` server. JavaScript and TypeScript files are included; TypeScript declaration files are excluded. Use `--destination`, `--target`, `--include`, and `--ignore` to change the sync scope.

## Configuration

Pass options on the command line or use a TOML file. For example:

```toml
source = "./src"
destination = "scripts"
target = "home"
include = ["*.txt"]
ignore = ["vendor"]
```

User settings load from `~/.config/bbrs.toml`. Place project overrides in `<reporoot>/.bbrs.toml`, or use `bbrs --config ./config.toml` to select a file. CLI options take precedence. Run `bbrs --help` for available flags.

Logs go to the terminal and `~/.local/state/bbrs/logs/`. Sync cache files are stored under `~/.local/state/bbrs/cache/`. These paths apply on Linux, Windows, and macOS.

See the [configuration and sync reference](docs/configuration.md) for all settings, pattern rules, defaults, logging, and cache behavior.
