# 08 - Controllable Turns

Every active user request is cancellable through one provider-agnostic mpv-agent operation. Cancellation is a terminal request outcome, not a second prompt and not an mpv action.

## User Surface

While a request is active, the GUI header shows a visible Stop control and the configured stop shortcut. Clicking the control or pressing that shortcut changes the request state to `Stopping`, disables repeated cancellation, and asks the private helper to cancel that request.

The stable script message `mpv-agent-cancel` requests the same operation for automation and alternate frontends. If no request is active, it has no effect beyond a bounded GUI notice.

Closing the GUI hides it without cancellation. The configured toggle shortcut toggles the GUI. Escape neither closes the panel nor stops the request.

## Helper Protocol

The helper server accepts an authenticated request-scoped cancellation request. Cancellation is idempotent: repeated requests for the same active request return the same accepted outcome, and an unknown or already completed request reports that it is no longer active.

An accepted cancellation closes that request's live tool gateway immediately, resolves outstanding tool waits as cancelled, and invokes the selected backend's cancellation mechanism. The original request completes with an action plan containing:

- `cancelled: true`;
- `cancel_reason`: `user` or `timeout`;
- an empty `actions` array;
- `conversation_restarted: true` when safe cancellation required replacing the provider runtime and conversation.

A cancelled response never contributes deferred actions. A gateway call that Lua already finished before cancellation remains executed; cancellation is not rollback. Calls that have not begun Lua execution are rejected after the gateway closes.

The owning mpv session continues to enforce one active request until the original request reaches this terminal response. Cancellation does not create an opportunity for overlapping turns.

## Timeouts

Request timeout uses the same cancellation path as the Stop control with `cancel_reason: timeout`. Timeout is displayed as a failure; an explicit user cancellation is displayed as a neutral system result and removes the active progress indicator.

The session helper allows a bounded cancellation grace period after the configured request timeout so it can interrupt or replace the provider runtime and return a deterministic terminal response. A client transport timeout must not leave provider work running silently.

## Provider Semantics

Built-in provider adapters use the strongest documented provider cancellation operation available:

- Codex sends `turn/interrupt` for the active thread and turn, then waits for terminal turn completion.
- OpenCode sends `POST /session/:id/abort`, then waits for the attached turn client to finish.
- Claude Code stops its persistent print-mode process because that CLI stream does not expose a documented stable mid-turn cancellation message. The next request starts a new process and conversation.

If Codex or OpenCode does not settle within the cancellation grace period, mpv-agent stops that provider runtime and discards its conversation before completing cancellation. The GUI appends the same provider-conversation restart boundary used for helper recovery.

Action proposers abort their HTTP request or child process. Custom session commands are terminated for the active task; any wrapper-owned remote work remains the wrapper's responsibility.

## Late Events

Progress, tool requests, results, and final output received after cancellation are ignored for the cancelled request. They cannot mutate mpv, append a successful assistant result, or become input to the next request.

The next request starts only after cancellation has reached its terminal response. It either continues the same provider conversation after a confirmed provider interrupt or starts the explicitly reported replacement conversation.
