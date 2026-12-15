# Lean 4 for Orca

Lean 4 editor plugin for [Orca](https://onorca.dev) desktop (`>=1.4.257`). It registers a custom `.lean` editor backed by `lake env lean --server` with a live split InfoView, LSP navigation, Unicode backslash input, 3-way merge on concurrent external edits, optional `lean-beam` probes, and `sbx` Docker sandbox support.

## Features

- **Live InfoView**: Connects to Lean's `$/lean/rpc/*` interactive goal protocol (with automatic fallback to `$/lean/plainGoal` and `$/lean/plainTermGoal`), showing tactic state, expected type, messages at cursor, file diagnostics, and pin/refresh controls.
- **LSP navigation and hover**: Hover types, diagnostics, document symbol outline (`Cmd/Ctrl+Shift+O`), Go to Definition (`F12` or `Cmd/Ctrl+Click`), Go to Type Definition, Go to Declaration, Peek Definition (`Alt+F12`), Find References (`Shift+F12`), and a right-click context menu.
- **Unicode input**: Backslash abbreviation table derived from `vscode-lean4` (`\alpha`, `\to`, `\forall`, etc.) with `Tab` and `Enter` completion.
- **Concurrent edit safety**: 3-way text merge over `orca.document.session` so agent or external writes merge cleanly with in-progress local edits.
- **Optional `lean-beam` integration**: When `lean-beam` is installed in the workspace or sandbox, the InfoView exposes fast `Beam Goals`, `Beam Sync`, `Beam Save`, and speculative `run-at` tactic probes.
- **`sbx` Docker sandbox support**: Detects mounted running `sbx` sandboxes and runs `lake env lean --server` and `lean-beam` inside the container via `sbx exec -i`. Stopped sandboxes fail closed and never execute host Lean tools on sandbox files.

## Requirements

- Orca desktop `>= 1.4.257`
- Lean 4 toolchain (`elan` / `lake` / `lean`, tested with Lean 4.35.0) available in the project or sandbox
- Optional: `lean-beam` (`>= 0.2.0`) for speculative tactic probes
- Optional: `sbx` CLI for Docker sandbox workspaces

## Install

Install directly from GitHub:

```sh
orca plugin install a-dangelo/orca-lean4
```

Or install from the Orca Community Plugins catalog once indexed. If you have not added the community marketplace yet (via Orca Settings -> Plugins -> Add marketplace, or the CLI), add and approve it first:

```sh
orca plugin catalog add https://github.com/stablyai/orca-community-plugins.git
# Re-run with the printed catalog fingerprint:
orca plugin catalog add https://github.com/stablyai/orca-community-plugins.git --approve <fingerprint>
```

Then install by plugin ID:

```sh
orca plugin install a-dangelo.lean4
```

Because this plugin runs a trusted worker (`lake env lean --server`, plus optional `lean-beam` and `sbx`), Orca prints the requested capabilities and a plugin approval fingerprint on first install. Re-run the install command with `--approve <fingerprint>` to enable it.

To update later:

```sh
orca plugin update a-dangelo.lean4
```

## Commands and shortcuts

| Action | Shortcut / Trigger |
| --- | --- |
| Go to Definition | `F12`, `Cmd/Ctrl+Click`, or right-click menu |
| Peek Definition | `Alt+F12` or right-click menu |
| Find References | `Shift+F12` or `Refs` button |
| Document Outline | `Cmd/Ctrl+Shift+O` or `Outline` button |
| Toggle InfoView | `Cmd/Ctrl+Shift+I` or `InfoView` button |
| Restart Active File | `Cmd/Ctrl+Shift+R` or `Restart File` button |
| Restart Language Server | Status bar item or Command Palette (`Lean 4: Restart Language Server`) |

## Settings

- `serverCommand` (default `""`): Override the language server command (defaults to `lake env lean --server`).
- `enableBeam` (default `true`): Show and enable the `lean-beam` probe bar when `lean-beam` is installed.
- `unicodeInput` (default `true`): Expand backslash Unicode abbreviations while typing.
- `infoViewDefaultOpen` (default `true`): Open the split InfoView automatically when opening a `.lean` file.

## Known limitations

- **Cross-file definitions in paired `sbx` sandboxes**: Orca desktop does not yet expose an API for plugins to open a new editor tab in a paired remote environment, so cross-file definitions inside paired sandboxes open in an expandable read-only peek drawer (with `Taller` and `Expand Context` controls). Local workspaces open workspace files directly in editor tabs and offer `Open File` on dependency peeks.
- **Unmounted container-only paths**: For paired `sbx` sandboxes, the plugin can only bind `.lean` files inside host-mounted sandbox directories (such as `.sbx/repo` or mounted `worktrees`). Files created in unmounted container-only directories remain unbound rather than falling back to local checkouts.

## Development

```sh
npm ci
npm run build:editor
npm run typecheck
npm test
npm run check
orca plugin validate .
orca plugin check .
```

To load your checkout into Orca desktop for local development (without leaving `node_modules/` in the loaded plugin folder):

```sh
orca plugin dev load .
```

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
