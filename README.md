# bbrs

`bbrs` syncs a local directory to Bitburner using the game's Remote API. It watches for local changes and syncs them while the game is connected.

`bbrs` uploads matching files and overwrites their remote copies. It never deletes remote files.

## Install

With the Go version specified in `go.mod`, run from this repository:

```sh
go install ./cmd/bbrs
```

Ensure your Go binary directory is on your PATH. You can also build locally with `make build` on systems with Make and a POSIX shell.

## Connect and sync

1. Start `bbrs`, giving it the local directory to sync:

   ```sh
   bbrs --source ./src
   ```

2. In Bitburner, open **Options → Remote API**, set the host to `127.0.0.1` and the port to `12525`, then connect.

3. Keep `bbrs` running while you edit. It syncs on connection and watches for changes. Stop it with Ctrl+C.

By default, files go to `bbrs` on the `home` server. JavaScript and TypeScript files are included; TypeScript declaration files are excluded. Use `--destination`, `--target`, `--include`, and `--ignore` to change the sync scope.

## Configuration

Pass options on the command line or use a JSON file. For example:

```json
{
  "source": "./src",
  "destination": "scripts",
  "target": "home",
  "include": ["*.txt"],
  "ignore": ["vendor"]
}
```

User settings load from `~/.config/bbrs.json`. Place project overrides in `<reporoot>/.bbrs.json`, or use `bbrs --config ./config.json` to select a file. CLI options take precedence. Run `bbrs --help` for available flags.

Logs go to the terminal and `~/.local/state/bbrs/logs/`. Sync cache files are stored under `~/.local/state/bbrs/cache/`. These paths apply on Linux, Windows, and macOS.

See the [configuration and sync reference](docs/configuration.md) for all settings, pattern rules, defaults, logging, and cache behavior.
