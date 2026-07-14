# 10 - Interactive Approvals

Restricted built-in provider backends may ask the user to authorize a provider-local operation that is outside the pre-authorized read and mpv gateway surface. With `mpv_access=ask`, any backend may also require authorization for an mpv mutation. mpv-agent presents both kinds inside its provider-neutral GUI. No terminal prompt is allowed.

## Policy

`agent_access=restricted` enables provider-local interactive approvals. `agent_access=unrestricted` bypasses those provider prompts.

Independently, `mpv_access=ask` requires approval for every mpv mutation. `guarded` and `unrestricted` do not prompt after their respective validation. The two authority boundaries have no combined bypass.

The decision surface is binary:

- `Approve once` authorizes only the displayed provider operation, requested turn-scoped permission, or one mpv mutation;
- `Deny` refuses it.

mpv-agent never converts `Approve once` into a provider session rule, persistent allowlist, or policy amendment. A provider or organization may still deny an approved operation.

The in-window decision defaults to `Deny`. Tab or the arrow keys select a decision, and Enter confirms it. The configured approval and denial shortcuts act directly. Escape leaves the decision pending so a close-intended keypress cannot race with a newly displayed approval. The modal displays these controls.

## Normalized Request

The helper sends Lua an `approval_request` on the active request channel:

```json
{
  "type": "approval_request",
  "request_id": "request-id",
  "id": "approval-id",
  "approval": {
    "provider": "codex",
    "kind": "command",
    "title": "Codex wants to run a command",
    "summary": "uv run subliminal ...",
    "details": "bounded provider details"
  }
}
```

`kind` is one of `command`, `file`, `network`, `tool`, or `permission`. The title is bounded to 120 characters, the summary to 500, and the details to 2,000. Values are untrusted plain text and must be ASS-escaped. The normalized request must not include provider credentials, environment values, hidden reasoning, or unrelated context.

Lua responds on the private result channel with the request and approval IDs plus `decision=approve|deny`. Only one approval is displayed at a time; polling pauses until that decision is posted, naturally serializing further events.

Lua creates and resolves an mpv mutation approval locally rather than transporting it as a provider approval. Its summary names the concrete command or property mutation. A live gateway call returns only after the decision. An action-proposer plan pauses before each mutation and resumes in order. Reads never require approval. Denial fails only the proposed action or tool call and does not execute it.

## Provider Mapping

Adapters use the provider's supported approval surface but expose only the normalized contract:

- Codex app-server command and file requests map approval to `accept` and denial to `decline`. Permission grants are limited to turn scope.
- Claude print mode uses a session-private MCP permission-prompt tool. Approval returns the provider's one-call allow response with the original input; denial returns its deny response.
- OpenCode uses `ask` permission rules, consumes the headless server event stream, and replies `once` or `reject` to each permission event.

Provider-specific “always,” session, remembered, policy-amendment, or auto-approve choices are never selected by restricted agent mode.

## Failure And Lifecycle

The approval wait shares the active request timeout and introduces no additional configuration value. Hiding the GUI preserves the unresolved approval and its remaining timeout. Explicit denial, Stop, helper loss, provider loss, request cancellation, or timeout denies every unresolved approval. A late decision after request completion has no effect.

Approval entries are retained and included by transcript copy after resolution. They are a useful user-visible record, not an audit log and not proof that no other provider activity occurred.
