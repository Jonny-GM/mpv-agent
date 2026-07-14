# 05 - Configuration

User-facing configuration is read from `script-opts/mpv-agent.conf` and from mpv `--script-opts` values for the `mpv-agent` script identifier.

Configuration names, accepted values, and defaults are part of the external contract.

Values outside the documented domains are configuration errors. The helper reports the error before backend initialization or inference and executes no action; it does not silently coerce invalid configured values to defaults. Lua represents omitted numeric overrides with an internal empty sentinel so an explicitly configured zero or malformed value remains distinguishable and is rejected.

## Instruction Extension

Users may add provider-agnostic preferences in:

```text
script-opts/mpv-agent/instructions.md
```

The normal option file remains `script-opts/mpv-agent.conf`; mpv's `mp.options` lookup requires that location. The subdirectory is only for companion files whose names are not mpv option identifiers.

The instruction extension is optional UTF-8 Markdown, limited to 32 KiB. It applies to the bundled AI backends `codex`, `claude`, `opencode`, and `openai-api`. It is appended after mandatory adapter instructions and cannot expand the action schema, provider permissions, or Lua validation policy. The custom backend owns its prompting and does not receive this file implicitly.

Persistent built-in provider conversations read the file on their first real user turn and retain it as conversation context. Changes therefore take effect in a new mpv session or a newly created provider conversation. The stateless `openai-api` backend reads and supplies it on every request. An absent or whitespace-only file adds no instructions; an unreadable, invalid-UTF-8, or oversized file fails the request safely before inference.

## Normal Configuration

The normal configuration surface is deliberately small:

| Option | Values | Default | Meaning |
| --- | --- | --- | --- |
| `enabled` | `yes`, `no` | `yes` | Enables the script. When `no`, mpv-agent registers no prompt behavior or helper process. |
| `backend` | `none`, `codex`, `claude`, `opencode`, `openai-api`, `custom-action` | `none` | Selects the concrete backend and its execution contract. |
| `agent_access` | `restricted`, `unrestricted` | `restricted` | Selects a built-in provider backend's authority outside the mpv gateway. |
| `mpv_access` | `guarded`, `ask`, `unrestricted` | `guarded` | Selects which valid mpv operations the gateway executes and whether mutations require approval. |
| `custom_command` | command string | empty | Required for `custom-action`; command implementing the action-plan protocol. |

The default `backend=none` produces a bounded configuration error and no mpv mutation. mpv-agent never silently chooses a provider; users select one by editing `mpv-agent.conf` after installation.

`codex`, `claude`, and `opencode` select the corresponding installed provider CLI. The executable name, persistent runtime protocol, session mechanism, and safe non-interactive arguments are adapter-owned rather than normal user choices. Model and reasoning-effort selection come from the provider's own configuration.

`openai-api` is different from `codex`: it calls an OpenAI-compatible Responses API once per request and receives a stateless action plan. It has no autonomous tools or provider conversation. Authentication comes from `OPENAI_API_KEY` by default.

## Automatic Lifecycle

Helper and provider startup follow [01 — Session lifecycle](01-session-lifecycle.md). No configuration key changes startup, warmup, conversation persistence, or backend-switching behavior.

## Agent Access

`agent_access=restricted` applies the provider-specific sandbox in [06 — Built-in provider adapters](06-builtin-provider-adapters.md) and the decision flow in [10 — Interactive approvals](10-interactive-approvals.md). Reads of discovered mpv configuration and script paths are always permitted. General writes, downloads, network operations, and arbitrary commands require approval once unless the provider denies them under a stronger policy.

`agent_access=unrestricted` deliberately requests the selected provider's unrestricted approval/sandbox bypass. The agent may then run arbitrary commands, use the network, and modify files as the mpv operating-system user without asking through mpv. `mpv_access` still applies to calls made through the mpv gateway, but it cannot constrain the provider's other unrestricted tools. Combining unrestricted agent access with a more restrictive mpv policy is therefore allowed as defense in depth, not as a complete authority boundary.

`agent_access` has no capability to control for `none`, `openai-api`, or `custom-action`. Their normal restricted default is ignored. Explicit `agent_access=unrestricted` with any of these backends is a configuration error rather than a silent no-op.

## mpv Access

`mpv_access` applies equally to built-in session agents and action proposers:

- `guarded` accepts any command or property reported by the running mpv instance except known escalation and external-effect routes. Mutations execute without an additional prompt after validation.
- `ask` accepts any command or property reported by the running mpv instance. Reads execute immediately; every mutation pauses the request for an in-window Approve once or Deny decision.
- `unrestricted` accepts any command or property reported by the running mpv instance and executes mutations without an mpv-agent approval.

All modes still require well-formed bounded scalar arguments, a live command/property name, the request's allowed action type, and the cumulative `max_actions` limit. Operating-system permissions, mpv's own validation, and provider policy may still refuse an operation.

Unknown configuration keys are errors. The helper and `doctor` report their names rather than interpreting them as aliases.

## Panel Shortcuts

mpv-agent-owned shortcuts accept mpv input key expressions. Each may be set to `none` to disable its default binding. Enabled shortcuts must be distinct.

| Option | Default | Action |
| --- | --- | --- |
| `key_toggle` | `Ctrl+a` | Open or hide the panel. |
| `key_stop` | `Ctrl+s` | Stop the active request. |
| `key_copy` | `Ctrl+c` | Copy the selected entry or current draft. |
| `key_copy_transcript` | `Ctrl+Shift+c` | Copy the retained transcript. |
| `key_approve` | `Ctrl+ENTER` | Approve the pending operation once. |
| `key_deny` | `Ctrl+ESC` | Deny the pending operation. |

The panel renders configured toggle, stop, and deny shortcuts in its controls. Send, text editing, paste, transcript navigation, and approval selection use mpv's built-in input conventions rather than mpv-agent shortcut options. The stable `mpv_agent/prompt` script binding remains available for `input.conf` users.

## Custom Backend

`backend=custom-action` runs `custom_command` independently for each request. The command receives action-proposer JSON on stdin and returns an action plan on stdout as specified in [03 — Backends](03-backends.md).

An absent command, unsupported protocol, launch failure, nonzero exit, timeout, or malformed result fails safely without executing actions.

## Advanced And Installer Options

These settings exist for installation, testing, or direct API integration and are not needed for ordinary built-in provider use:

| Option | Values | Default | Meaning |
| --- | --- | --- | --- |
| `timeout_sec` | positive integer | backend-dependent | End-to-end deadline for one user request, including provider work and approval/tool waits. Session-agent backends (`codex`, `claude`, `opencode`) default to 120 seconds; action proposers default to 30 seconds. Internal health, polling, and cancellation transport waits are separate implementation details. |
| `max_actions` | positive integer | `5` | Maximum cumulative mpv mutations accepted for one request across live gateway calls and final-plan actions. Read-only mpv queries and provider-local shell, file, and network work do not count. |
| `openai_model` | model string | `gpt-5.4-mini` | Model used by `openai-api`. |
| `openai_base_url` | URL | `https://api.openai.com/v1` | OpenAI-compatible API base URL. |
| `openai_api_key_env` | environment variable name | `OPENAI_API_KEY` | Environment variable used for API authentication. |

There is no configuration switch for reading mpv configuration files. Backends in the session-agent family always receive read-only access to discovered mpv configuration and script roots. File contents remain untrusted data.

Backend options are helper routing data. They are not included in model-visible media context. Internal Node/helper paths come only from the installer-owned manifest and are not user configuration.

Family identifiers, adapter identifiers, provider commands, executable overrides, CLI arguments, model-effort settings, startup modes, and warmup modes are not configuration keys.
