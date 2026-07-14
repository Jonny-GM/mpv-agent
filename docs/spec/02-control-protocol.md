# 02 - Control Protocol

The control protocol is the contract between `mpv-agent.lua` and the `mpv-agent` helper.

The protocol is JSON. Message framing is transport-specific, but each framed payload is one JSON object.

## Transport

The default transport is private and per-session.

Allowed default transport implementations are:

- loopback HTTP between a short-lived helper client and the per-session helper server;
- Unix domain socket;
- Windows named pipe;
- localhost socket bound to loopback only.

The transport must not be a public TCP listener. Any socket, pipe path, local port, auth token, or session file must be unique to the mpv session and cleaned up when the session ends.

## Request Message

When the user submits a prompt to an `mpv-action-proposer`, the Lua script sends:

```json
{
  "type": "user_request",
  "request_id": "session-local-id",
  "prompt": "set secondary subs to Russian",
  "context": {},
  "allowed_actions": []
}
```

Fields:

- `type`: always `user_request` for user prompts.
- `request_id`: unique within the mpv session.
- `prompt`: the exact user request text.
- `context`: current mpv/session context as described in [04 — Context and safety](04-context-and-safety.md).
- `allowed_actions`: the action types the Lua script will consider for this request.

The helper must treat `allowed_actions` as authoritative. It may return fewer actions, but it must not invent executable action types outside that list.

## Response Message

The helper replies:

```json
{
  "type": "action_plan",
  "request_id": "session-local-id",
  "message": "Setting secondary subtitles to Russian.",
  "actions": [
    {
      "type": "set_property",
      "property": "secondary-sid",
      "value": 2
    }
  ]
}
```

Fields:

- `type`: always `action_plan` for executable responses.
- `request_id`: copied from the request.
- `message`: optional text suitable for the GUI transcript.
- `cancelled`: optional boolean; true only for the terminal cancellation response in [08 — Controllable turns](08-controllable-turns.md).
- `cancel_reason`: required when `cancelled` is true and equal to `user` or `timeout`.
- `conversation_restarted`: optional boolean indicating that safe cancellation replaced the provider runtime and conversation.
- `error`: optional boolean; `true` marks a normalized backend/configuration failure rather than a successful text-only response.
- `actions`: ordered list of proposed actions.

`type` and `actions` are required. `message`, when present, must be a string. `error`, when present, must be a boolean. Missing fields and wrong field types are malformed backend output rather than an empty successful plan.

The Lua script verifies that `request_id` matches the active request and validates every action before execution. Invalid actions are rejected; model output is never executed merely because it is well-formed JSON.

## Action Model

The baseline action surface is generic mpv RPC-like access, not a large natural-language tool catalog.

The initial action-plan surface is:

- `command`: execute a command reported by the running mpv instance, subject to `mpv_access` and argument validation.
- `set_property`: set a property reported by the running mpv instance, subject to `mpv_access` and value validation.
- `show_osd`: display a bounded user-facing status message.

Property reads are supplied in request context rather than represented as final-plan actions. Property observation and interactive confirmation are not final-plan action types. Session agents may read properties through the gateway, and `mpv_access=ask` may pause either a live mutation or final-plan mutation for approval.

The baseline action surface stays close to mpv's own command/property/script-message model. Higher-level typed wrappers such as `set_secondary_sub`, `set_audio`, or `seek_relative` are intentionally not part of the default contract.

## mpv Session Tool Model

For backends in the `mpv-session-agent` family, the same primitive action surface becomes a tool surface the agent can call during its task, not merely a final response format.

In that model, mpv access is one tool among others. A session agent may use mpv tools together with other approved tools such as reading mpv configuration, inspecting user scripts, running subtitle helpers, or asking for confirmation.

The initial mpv session-tool surface remains generic and close to mpv's command/property model:

- `mpv.command`;
- `mpv.get_property`;
- `mpv.set_property`;
- `mpv.show_osd`.

Every mutating mpv tool call still passes through the Lua validation and execution rules in this document.

## mpv Tool Gateway

For built-in provider adapters, the helper may receive mpv tool requests while a user task is still running.

The Lua script remains the mpv executor. The helper must not satisfy mutating mpv tool requests by giving an agent direct mpv IPC authority.

The gateway contract is:

- session-agent adapter receives a tool request from the agent, usually through `mpv-agent-tool` or a provider-integrated tool mechanism;
- helper associates the request with the current mpv session and request scope;
- mutating tool requests become actions that Lua validates using the same validation rules as final action plans;
- Lua executes valid mutating requests while the provider task is still running and returns a result whose encoded payload is at most 16 KiB;
- helper returns that result to the agent as tool output;
- invalid or disallowed requests fail safely and do not execute partial mutations.

The transport used for in-flight tool requests is implementation-specific. It may be a polling loop over the private helper channel, a streaming helper response, a named pipe, a localhost socket, or another private per-session mechanism. Public unauthenticated transports are not allowed.

The helper may answer read-only requests from a fresh Lua read, a recent context snapshot, or a documented cache. If the answer may be stale, the tool result must not claim it is fresh.

## Execution Rules

The Lua script is the executor.

Before executing an action, it checks:

- the action type is allowed for the request;
- the target command or property is reported by the running mpv instance and permitted by `mpv_access`;
- every value has the expected type and range;
- track IDs refer to tracks present in the current `track-list` when applicable;
- the cumulative accepted action count for the user request, including live tool actions, does not exceed the configured maximum;
- the action does not require confirmation, or confirmation has been granted.

If validation fails, the Lua script does not execute that action. It appends a bounded GUI tool/error entry and may report the validation failure back to the helper.

Validated `set_property` and `command` mutations execute with mpv's `osd-auto` command prefix. This preserves mpv's native operation-specific OSD feedback without using the chat panel as a transient OSD channel.

Known media-control commands have these narrower argument contracts in guarded mode:

- `seek` accepts an offset and optional mode. Relative offsets are bounded to plus or minus 86400 seconds; absolute-percent targets are between 0 and 100; absolute targets are non-negative and do not exceed known media duration.
- `cycle` accepts a guarded-permitted property and optional `up` or `down` direction.
- `playlist-next` and `playlist-prev` accept no arguments.
- `sub-add` accepts an existing local file path plus optional `select`, `auto`, or `cached` flags, bounded title, and bounded language. URLs and nonexistent paths are rejected so external download/network work remains under the agent permission policy rather than mpv's command path.

Extra command arguments are invalid.

Other available commands accept at most 31 bounded scalar arguments; other available properties accept one bounded scalar value. Lua tables, non-finite numbers, and oversized strings are rejected. `mpv_access=ask` and `mpv_access=unrestricted` use this generic contract for all available names, leaving semantic validation to mpv after the configured approval decision.

### Guarded denylist

`mpv_access=guarded` blocks commands that cross from media control into process execution, code/config loading, file output, script-message injection, arbitrary overlays or external media, or filter graphs. The command denylist is:

`run`, `subprocess`, `load-script`, `loadfile`, `loadlist`, `load-config-file`, `apply-profile`, `dump-cache`, `ab-loop-dump-cache`, `screenshot`, `screenshot-to-file`, `script-message`, `script-message-to`, `write-watch-later-config`, `overlay-add`, `audio-add`, `video-add`, `vf`, and `af`.

Guarded mode also blocks mutation or reading of these properties:

`input-ipc-server`, `scripts`, `script-opts`, `load-scripts`, `stream-record`, `screenshot-directory`, `watch-later-directory`, `watch-history-path`, `log-file`, `audio-file`, `sub-file`, `external-files`, `cover-art-files`, `cookies-file`, `cache-dir`, `icc-profile`, `glsl-shaders`, `vf`, and `af`, plus property names beginning with `ytdl`, `http-header`, or `tls`.

Property-mutating commands such as `set`, `add`, `multiply`, `cycle`, `cycle-values`, and `change-list` are rejected in guarded mode when their target property is denylisted. `sub-add` is the guarded exception for external subtitle media: it retains the existing-local-file-only contract above.
