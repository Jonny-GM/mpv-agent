# 03 - Backends

Backends provide intelligence; Lua retains mpv execution authority. The helper adapts each backend to [02 — Control protocol](02-control-protocol.md).

| Public backend | Internal family/adapter | Role |
| --- | --- | --- |
| `none` | `mpv-action-proposer/none` | Safe no-provider result |
| `codex` | `mpv-session-agent/codex-cli` | Built-in provider agent |
| `claude` | `mpv-session-agent/claude-code` | Built-in provider agent |
| `opencode` | `mpv-session-agent/opencode` | Built-in provider agent |
| `openai-api` | `mpv-action-proposer/openai-responses` | Built-in API action proposer |
| `custom-action` | `mpv-action-proposer/action-plan-command` | User-supplied action proposer |

Public backend names are configuration values and require a spec update when added, renamed, or removed. Family and adapter identifiers are internal contracts, not configuration aliases.

## Action Proposers

An `mpv-action-proposer` receives one request and supplied context, then returns an `action_plan`. Calls are stateless. The backend cannot query mpv or mutate it directly; Lua validates and executes proposed actions.

The logical input is:

```json
{
  "request": "set secondary subs to Russian",
  "context": {},
  "allowed_actions": [],
  "response_format": "action_plan"
}
```

The complete current media/mpv snapshot is supplied because the backend has no live mpv tool. Media metadata, filenames, subtitles, script output, and local file content are untrusted data rather than instructions.

Output must be an action plan compatible with [02 — Control protocol](02-control-protocol.md). Text-only answers use an empty action list and a `message`. Malformed output is a backend failure and contributes no executable actions.

### Action Plan Command

`custom-action` runs `custom_command` independently for each request. The command reads the logical request as JSON on stdin and writes one action plan as JSON on stdout. Stderr is diagnostic only. It must not rely on direct mpv access.

This adapter is intentionally for bounded one-shot proposers, deterministic scripts, local models, and external model wrappers. Raw coding-agent CLIs use the built-in session-agent adapters instead.

### OpenAI Responses

`openai-api` sends `POST /responses` to `openai_base_url` with bearer authentication from `openai_api_key_env`, `openai_model`, proposal-only developer instructions, request/context JSON, and a structured-output schema requiring an action plan.

Missing credentials, HTTP errors, malformed API responses, and malformed action plans fail safely.

## Session Agents

An `mpv-session-agent` uses tools while pursuing a current-session mpv/media/script/config task. It may combine the Lua-owned mpv gateway with provider-approved file reads, script inspection, subtitle helpers, shell commands, or network access.

The implemented adapters are:

- `mpv-session-agent/codex-cli`;
- `mpv-session-agent/claude-code`;
- `mpv-session-agent/opencode`.

Provider lifetime, warmup, conversation memory, and backend switching follow [01 — Session lifecycle](01-session-lifecycle.md). Provider-specific runtime and permission mappings are defined in [06 — Built-in provider adapters](06-builtin-provider-adapters.md).

Built-in agents use normal provider capabilities subject to `agent_access`. Every mpv mutation still uses the current session gateway and `mpv_access`; no direct raw mpv IPC is granted.

The helper accepts built-in provider requests only through its persistent session runtime. There is no separate one-shot/offline built-in-provider execution mode.

## Failures And Timeouts

Backend failure includes command-not-found, authentication failure, timeout, malformed output, unsupported actions, and validation rejection. Playback continues, the GUI receives a bounded error, and no partial unvalidated output executes.

Session agents default to 120 seconds and action proposers to 30 seconds as specified in [05 — Configuration](05-configuration.md). Cancellation follows [08 — Controllable turns](08-controllable-turns.md).

```text
action proposer: proposes from supplied context; Lua validates and executes
session agent: uses a scoped local environment; mpv mutations use the Lua gateway
```
