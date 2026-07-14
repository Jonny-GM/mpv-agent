# 01 - Session Lifecycle

An mpv session is one running mpv instance/window with `mpv-agent.lua` loaded.

## One Helper And Logical Agent Scope Per mpv Session

Each mpv session owns at most one `mpv-agent` helper process.

The helper is private to that mpv session. It is not shared with other mpv windows, and it does not accept requests from unrelated mpv instances.

This avoids routing ambiguity: a prompt entered in one mpv window always applies to that window.

The helper assigns one stable logical session ID for its lifetime. Backends in the session-agent family use that ID directly or map it to a provider conversation and runtime.

## Startup

When enabled, Lua starts the private helper server when `mpv-agent.lua` loads. Starting the helper does not invoke a model or require a configured backend.

For a built-in provider backend, the first `file-loaded` event asynchronously starts the provider runtime and creates or reserves its conversation/thread using provider operations that do not require inference. If the event has not occurred or warmup fails, the first request performs the same initialization lazily.

Warmup is provider-agnostic, asynchronous, and idempotent for the selected provider runtime. It never sends a dummy model turn, consumes a generated assistant turn, or alters conversation history. It is not a promise of provider-side KV-cache or prompt-cache prefill; providers may cache stable prefixes during real turns outside mpv-agent's contract.

Every user request carries a fresh snapshot containing the current mpv context described in [04 — Context and safety](04-context-and-safety.md). Request-time context remains authoritative because playback state may change after helper or provider initialization.

The helper runs as a long-lived per-session server. Because mpv Lua does not provide a portable persistent duplex pipe to a child process, the Lua script may invoke a short-lived helper client per request to relay JSON to the session server. That client is transport plumbing, not a separate agent session.

## User Invocation

The script registers the script message `mpv-agent-ask`.

Users and tests may invoke the agent with:

```text
script-message mpv-agent-ask "set secondary subs to Russian"
```

The script also registers `ask` as a convenience alias. `mpv-agent-ask` is the stable public message name because it avoids collisions with other scripts.

The script registers the configured `key_toggle` shortcut, `Ctrl+A` by default, for opening the interactive prompt. Users may also target the explicit `mpv_agent/prompt` script binding through `input.conf`, because mpv normalizes the `mpv-agent.lua` script name to `mpv_agent` for script-binding routing.

## Lifetime

The helper persists across file changes, playlist movement, and repeated prompts within the same mpv window.

The helper exits when the mpv session exits. The Lua script requests graceful shutdown and cleans up its private channel. The helper also watches its mpv parent process and exits if that parent disappears without a graceful shutdown.

Before dispatching each prompt, Lua health-checks an existing helper. If the helper crashed or exited unexpectedly, that prompt starts a fresh helper for the same mpv session. The user-visible behavior is a new logical agent conversation, not loss of mpv playback.

## Active Request Policy

Each mpv session runs at most one AI request at a time. If another prompt arrives while one is active, Lua does not send it to the helper or execute any action for it. The GUI retains the attempted draft and shows a bounded busy notice. Requests are not queued or replaced. Explicit cancellation follows [08 — Controllable turns](08-controllable-turns.md).

While a request is active, the GUI creates one mutable progress entry, emits adapter progress when available, and refreshes elapsed whole seconds in that entry's label. Request dispatch, progress, and completion are logged at info level so normal diagnostic logs distinguish a slow agent from a stalled provider adapter.

## No Global Daemon

The default product does not require the user to install, start, supervise, or route requests through a global daemon.

Backends may invoke provider CLIs, local model servers, or command tools as implementation details. Those tools are backend dependencies, not the mpv-agent session owner.

## Session Memory

Built-in provider adapters use the provider's conversation/session mechanism as the authoritative conversational memory. The helper starts one provider runtime on the first `file-loaded` event, or lazily on the first request, and keeps it alive until the helper exits. The helper must not approximate the conversation by replaying a helper-maintained list of recent prompts.

Static adapter policy, tool instructions, and any configured instruction extension are supplied on the first real user turn only. Later turns contain the user request plus fresh dynamic mpv context. The provider conversation is authoritative for history and retains the first-turn instructions; mpv-agent does not send synthetic first-turn or continuation narration.

Every turn still supplies a fresh mpv context snapshot. When remembered conversation state conflicts with the fresh snapshot, the fresh snapshot is authoritative.

Action proposers remain stateless one-shot backends. They receive the current request and context but do not acquire a provider conversation merely because they run through a per-session helper.

Because `openai-api` is stateless, its configured instruction extension is included independently on every request.

Provider conversation records may remain in the provider CLI's own storage according to that CLI's retention behavior. mpv-agent does not reuse them after the owning helper exits, so conversation state never crosses into a later mpv session by default.

## Backend Switching

The backend is resolved for each request from that request's configuration snapshot. A request already in progress never changes backend.

The helper retains at most one provider runtime and conversation per built-in provider backend and `agent_access` value. Switching to another backend leaves the first runtime and conversation dormant; switching back reuses it. Changing `agent_access` stops that backend's old runtime and starts a new runtime and conversation. `mpv_access` is enforced by Lua per request and does not select a provider runtime.

Requests handled by an action proposer do not alter or consume built-in provider conversation state.

## Multiple mpv Windows

Multiple mpv windows produce multiple independent helpers.

No user prompt, action plan, confirmation, or session memory crosses between windows.
