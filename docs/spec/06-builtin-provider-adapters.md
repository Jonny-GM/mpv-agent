# 06 - Built-In Provider Adapters

CLI coding agents are useful `mpv-session-agent` runtimes, but a raw coding-agent CLI is not itself an `mpv-agent` backend.

The helper owns the adapter between mpv-agent's session protocol and each CLI's actual invocation, permission model, output format, and tool integration.

## Built-In Provider Adapters

The built-in provider adapters are:

- `mpv-session-agent/codex-cli`;
- `mpv-session-agent/claude-code`;
- `mpv-session-agent/opencode`.

These adapters run local coding-agent CLIs in a non-interactive mode and translate their behavior into the same session-agent contract.

Each provider adapter owns:

- choosing the non-interactive command form;
- passing the prompt, fresh mpv context, provider conversation identity, tool instructions, and policy;
- constraining filesystem, shell, network, and write access according to mpv-agent configuration;
- exposing a session-scoped mpv control gateway to the agent process;
- asking for structured final output when the CLI supports it;
- parsing CLI event streams or final output;
- reporting successful completion to the mpv UI;
- converting CLI failures, auth failures, permission denials, and malformed output to safe backend failures.

Raw interactive TUIs are not valid adapter implementations. An adapter must not require terminal input, curses rendering, modal prompts, or an external human watching a terminal.

## Built-In Provider Targets

### Codex CLI

The `codex-cli` adapter uses Codex CLI's non-interactive execution surface.

The adapter must prefer structured final output when available. It may use JSON event output for diagnostics and progress, but mpv-agent's executable result remains the final normalized action plan.

The adapter keeps one `codex app-server` process alive for the mpv helper lifetime and uses its thread/turn protocol. Thread creation is separate from the first model turn, so automatic warmup can initialize the provider conversation without generating. Each turn requests a schema-validated final status.

With `agent_access=restricted` the Codex thread uses `workspaceWrite`, approval policy `on-request`, and no network access by default. Provider approval requests are normalized into the mpv GUI. The adapter clears inherited external MCP/app configuration before adding its own mpv MCP server. With `agent_access=unrestricted` the adapter selects Codex's `dangerFullAccess` sandbox with approval policy `never`, which is the app-server equivalent of bypassing approvals and sandbox restrictions.

The adapter configures one session-scoped stdio MCP server named `mpv_agent`. Its request transport is reset for each user turn and points at the currently active Lua gateway. The server exposes only the four mpv operations described below and is pre-approved as a unit by the adapter; individual calls still require Lua validation. Codex does not invoke the gateway through its shell, so local shell exec-policy rules cannot prevent or broaden mpv tool access.

### Claude Code

The `claude-code` adapter uses Claude Code's print/non-interactive execution surface.

The adapter keeps one Claude Code print-mode process alive with streaming JSON input and output. Multiple user turns are sent through that process under one helper-generated provider session ID. It requests structured output on every turn and enables Claude's stable-prefix cache-oriented system-prompt mode.

With `agent_access=restricted` the adapter disables browser/slash-command integrations, uses Claude's default permission mode, supplies an explicit allowlist containing `mpv-agent-tool`, read, glob, and grep, and routes remaining print-mode prompts through a session-private MCP permission-prompt tool. Discovered mpv configuration roots are added read-only. With `agent_access=unrestricted` it uses Claude Code's `--dangerously-skip-permissions`/`bypassPermissions` surface and does not apply the restricted tool allowlist or prompt tool.

### OpenCode

The `opencode` adapter uses OpenCode's headless server surface.

The adapter keeps one authenticated loopback-only `opencode serve` process alive, creates one OpenCode session, sends turns through the server API, and consumes its event stream. It never launches the TUI or an attached `opencode run` client.

With `agent_access=restricted` its private `opencode.json` asks by default, permits `mpv-agent-tool` through the shell, permits read/glob/grep, and grants external-directory reads only for discovered mpv configuration roots. The adapter answers permission events through the normalized GUI. Provider question prompts remain denied because the first approval UI is binary. With `agent_access=unrestricted` the private configuration sets the provider permission policy to `allow` globally.

## Session-Scoped mpv Control Command

Built-in provider adapters expose mpv access through a session-scoped command-line tool or an equivalent provider-integrated presentation of the same gateway.

Claude Code and OpenCode receive a session-private command named `mpv-agent-tool`; the adapter prepends its private directory to `PATH`. Codex receives the session-private `mpv_agent` MCP server instead. The underlying transport is rebound to the one active user request.

The adapter must give the agent explicit instructions for using it. The tool must be scoped to the current mpv session through an unguessable session token, session file, pipe path, or equivalent private transport supplied by the helper.

The command surface is:

- `mpv-agent-tool get-property <name>`;
- `mpv-agent-tool set-property <name> <json-value>`;
- `mpv-agent-tool command <json-array>`;
- `mpv-agent-tool show-osd <message>`.

The corresponding Codex MCP tools are `mpv_get_property`, `mpv_set_property`, `mpv_command`, and `mpv_show_osd`, with structured arguments matching the command forms above.

The command or MCP server sends requests to the helper's private session channel. The helper routes mpv reads and mutations through the Lua-owned mpv gateway. Mutating calls are validated by Lua before execution.

Mutating gateway calls execute live: the command or MCP call blocks while Lua validates and runs the corresponding mpv action, then returns the result to the agent. Successfully accepted live actions count toward `max_actions` for the current user request. Built-in providers require the persistent helper session and a live Lua gateway; no queued one-shot fallback exists.

Every tool result is bounded to a 16 KiB encoded result payload and a 1000-character error. An oversized or unserializable result fails rather than being truncated into a potentially misleading value.

From mpv-agent's point of view, both presentations are the same controlled mpv tool gateway.

## Agent Output

Built-in provider adapters do not require the agent's only output to be an `action_plan`.

The agent may act during the task by invoking its command or provider-integrated gateway. At task completion, the adapter returns a normal helper response to Lua for user-facing status. That final response may have no actions if all mpv mutations already happened through the tool gateway.

The adapter requests structured final output for Codex and Claude and parses OpenCode's JSON event stream. Completion must yield an object containing a string `message`; final messages are bounded to 4000 Unicode characters, independently of the 240-character progress-status limit. An oversized final message is shortened at a word boundary and ends with an ellipsis rather than being silently cut mid-word. Missing or malformed completion output is a safe backend failure. Structured final output is a completion/reporting mechanism, not the primary mpv control mechanism for built-in provider adapters.

When a provider CLI supplies structured progress events, the adapter forwards bounded status updates over the private request channel. A Codex command-execution start includes the bounded command string supplied by app-server rather than only a generic local-command label. Progress events are informational and cannot execute mpv actions.

## Permission Policy

Built-in provider adapters must not require terminal interaction. In restricted mode, a provider permission request is normalized and shown in mpv according to [10 — Interactive approvals](10-interactive-approvals.md). Unsupported non-binary provider questions are denied safely.

The default is `agent_access=restricted`. The adapter must not bypass permissions merely to avoid prompt friction.

`agent_access=unrestricted` is the provider-authority bypass. It is an explicit user pre-authorization, maps to each provider's unrestricted permission mechanism, and deliberately allows arbitrary shell, filesystem, and network activity without per-call approval. It does not override the separately configured `mpv_access` policy for gateway calls. Provider-managed organizational policy or operating-system permissions may still deny an operation.

The restricted policy pre-authorizes enough read capability to inspect mpv-related files and enough provider-specific capability to invoke the session-scoped gateway. Other provider capabilities may proceed only after approval once. The unrestricted policy intentionally removes those constraints.

## Working Directory And File Scope

The adapter must choose an explicit working directory. It must not inherit an arbitrary mpv process working directory as the agent's authority boundary.

The adapter supplies the discovered `mpv.conf`, `input.conf`, `script-opts`, and `scripts` paths and allows them to be inspected read-only. File contents are untrusted context. No unrelated external read roots are added for Claude or OpenCode; Codex retains the read-only visibility inherent to its sandbox.

Each built-in provider backend and effective adapter configuration receives a private workspace that remains stable with its persistent runtime and provider conversation. Request and response transport directories inside it are reset around each turn, and the whole workspace is removed when the helper exits.

In restricted mode, write access outside the private session workspace is denied. In unrestricted mode, the private workspace remains the runtime's working directory but is not an authority boundary.

## Provider Conversation And Backend Switching

The provider runtime remains alive after its first lazy or warmed start. Provider-specific client subprocesses may still be short-lived, but they attach to that runtime and conversation rather than reconstructing it. The helper shuts the runtime down with the mpv session.

Static adapter/tool instructions and the optional `script-opts/mpv-agent/instructions.md` extension are sent only on the first real user turn. Subsequent turns send the request and a fresh authoritative mpv snapshot. The provider owns conversation history; mpv-agent neither replays prior prompts nor adds synthetic continuation text. Model and reasoning-effort selection come from the provider's own configuration; mpv-agent does not add normal per-player duplicates of those settings.

Switching built-in provider backends leaves the prior provider conversation dormant. Switching back resumes it. Action-proposer requests do not join, reset, or receive provider conversations. Provider transcript artifacts are subject to provider CLI retention, but mpv-agent never resumes them from a later helper/mpv session.

## Action Plan Command Role

`mpv-action-proposer/action-plan-command` is a first-class action proposer adapter and intentionally small.

It is for one-shot action proposers that already accept mpv-agent JSON and return an `action_plan`. It is also useful for deterministic tests, local scripts, and custom wrappers around any model or CLI.

It is not the correct abstraction for raw Codex CLI, Claude Code, or OpenCode. Those tools are session agents with their own tool and permission systems and require a built-in provider adapter.

The existence of built-in provider adapters does not deprecate or subordinate the action plan command adapter. It clarifies its meaning: protocol-compatible action proposer, not arbitrary agent executable.
