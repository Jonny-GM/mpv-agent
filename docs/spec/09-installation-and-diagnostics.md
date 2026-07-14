# 09 - Installation And Diagnostics

The project provides remote bootstrap plus local installation, update, and diagnostic maintenance scripts. They prepare and inspect an mpv integration but do not install a user-facing `mpv-agent` command.

## Remote Bootstrap

The repository provides `install.sh` for Linux/macOS and `install.ps1` for Windows. Their documented one-line entrypoints are a `curl` pipeline to `bash` and an `Invoke-RestMethod` (`irm`) pipeline to `Invoke-Expression` (`iex`).

Each bootstrap downloads the selected GitHub source archive, hashes and validates its expected package files, and stores it under a content-addressed `snapshots` directory in the platform application-data location:

- `${XDG_DATA_HOME:-$HOME/.local/share}/mpv-agent` on Linux;
- `~/Library/Application Support/mpv-agent` on macOS;
- `%LOCALAPPDATA%\mpv-agent` on Windows.

`MPV_AGENT_INSTALL_ROOT` overrides that managed root. `MPV_AGENT_REF` or `--ref`/`-Ref` selects a tag or simple branch name and defaults to the current release tag, `v1.0.1`. `MPV_CONFIG_DIR` or `--config-dir`/`-ConfigDir` selects the mpv configuration directory. A ref contains only letters, numbers, dot, underscore, and hyphen. `GITHUB_TOKEN`, when present, is sent as a bearer token for private archive access; callers fetching the bootstrap itself from a private repository must likewise authenticate that request.

After validation, the bootstrap invokes the managed snapshot's normal `install` command. Running the bootstrap again is the remote update path: configuration is preserved, while the manifest is repointed to the downloaded snapshot. Snapshots are not overwritten or automatically deleted because a running mpv instance may still reference an older helper. The bootstrap never installs Node.js, mpv, or provider CLIs.

## Commands

```sh
node scripts/setup.js install [--config-dir <path>] [--agent-access <restricted|unrestricted>] [--mpv-access <guarded|ask|unrestricted>]
node scripts/setup.js update [--config-dir <path>] [--agent-access <restricted|unrestricted>] [--mpv-access <guarded|ask|unrestricted>]
node scripts/setup.js doctor [--config-dir <path>] [--json]
```

These commands invoke `scripts/setup.js` directly from the checkout or package. npm and an install-dependencies step are not required. The runtime helper remains an internal Node entry point referenced by absolute path from the installer-owned manifest; it is not a general command installed on `PATH`.

After install or update, the command reports the configured panel toggle. When that default binding is disabled, it names the stable `mpv_agent/prompt` script binding instead.

`install` copies the bundled `mpv-agent.lua` into the selected mpv `scripts` directory, creates a new configuration from the repository's canonical `script-opts/mpv-agent.conf` template, and records private helper routing in an install manifest. It is idempotent.

`update` performs the same local synchronization using the currently running mpv-agent package or checkout. It preserves existing user configuration and does not fetch from a network source; remote fetching belongs only to the bootstrap scripts.

`doctor` is read-only. It reports platform, mpv, Node.js, installed-file, configuration, helper-routing, authentication-prerequisite, and selected-provider checks. Human-readable output uses `PASS`, `WARN`, and `FAIL`; `--json` emits the same results as structured JSON. The command exits nonzero when any `FAIL` result exists and remains zero for warnings alone.

## Config Directory Discovery

The commands select one mpv configuration directory in this order:

1. `--config-dir`;
2. `MPV_CONFIG_DIR`;
3. `portable_config` beside the resolved mpv executable when that directory exists;
4. the mpv executable directory when it already contains `scripts`, `script-opts`, or `mpv.conf`;
5. an existing `mpv` child of the executable directory when that child contains `scripts`, `script-opts`, or `mpv.conf`;
6. the platform user configuration directory: `%APPDATA%\mpv` on Windows, `$XDG_CONFIG_HOME/mpv` when set, otherwise `~/.config/mpv`.

The selected path is shown before installation. Discovery never writes to more than one candidate.

## Installed Files

The installer owns only:

- `scripts/mpv-agent.lua`;
- `script-opts/mpv-agent.install.json`.

The optional user-owned `script-opts/mpv-agent/instructions.md` file is neither created nor modified by install or update.

The manifest has `schema_version: 1` and records the selected config directory, internal helper and Node paths, package version, installed Lua hash, and update time. It contains no credentials.

If an owned file must be replaced, the previous contents are copied first to a timestamped directory under `mpv-agent-backups` in the selected config directory. Backups are outside `scripts`, so mpv does not attempt to load them. No unrelated mpv file is changed.

## Configuration Preservation

Install and update always refresh the manifest's internal Node executable and helper entrypoint paths. These paths are not user-configurable options.

Existing configuration lines, comments, and values are otherwise preserved. `--agent-access` and `--mpv-access` change those values explicitly. A new configuration uses `backend=none`, `agent_access=restricted`, and `mpv_access=guarded`; the installer never selects a provider. Install and update do not accept a backend option, so users choose or change it only in `mpv-agent.conf`.

Accepted keys and values are defined by [05 — Configuration](05-configuration.md). Unknown keys and invalid combinations fail before installed files are changed.

## Platform And Provider Checks

Supported installer hosts are Windows, Linux, and macOS with Node.js 20 or newer. `doctor` requires mpv 0.41 or newer for the interactive GUI and checks that the selected built-in provider executable is on `PATH`.

For `openai-api`, `doctor` checks that the configured API-key environment variable exists without reading or displaying its value. For `custom-action`, it checks that `custom_command` is non-empty but does not execute it. Provider authentication is not tested by running a model turn; the opt-in provider smoke commands remain the end-to-end authentication checks.

Diagnostics never print secrets and never mutate mpv, provider state, or configuration.
