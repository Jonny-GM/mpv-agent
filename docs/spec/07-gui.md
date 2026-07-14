# 07 - In-Window GUI

mpv-agent presents interaction through one in-window chat panel owned by the Lua script. It does not use transient OSD messages for its own prompts, progress, completion, or errors.

The panel is an mpv-native, script-owned ASS overlay that renders its header, transcript, and editable composer. It does not require an external window, browser, GUI toolkit, uosc, another OSC, or mpv's built-in console.

## Session Scope

Each mpv instance owns one panel and one in-memory display transcript. The transcript and unfinished draft persist across panel close/reopen, file changes, and playlist movement, and are discarded when that mpv instance exits.

The GUI does not persist prompts or transcript entries to disk. Provider-owned conversation retention follows [01 — Session lifecycle](01-session-lifecycle.md) and is independent of the bounded display transcript.

The configured `key_toggle` shortcut, `Ctrl+A` by default, toggles the panel open or hidden. The close control performs the same hide operation without cancelling active work. Escape is not a close shortcut. A request received through the stable `mpv-agent-ask` script message opens the panel before dispatch.

The script publishes `user-data/mpv-agent/gui-open` as a boolean so other scripts and conditional profiles can react without mpv-agent depending on them.

## Layout

The panel is bottom-docked and centered, targets 80 percent of the OSD width, and uses at most 55 percent of its height. When an active OSC publishes a bottom margin through `user-data/osc/margins`, the panel moves above that margin. It follows margin changes while open, including OSCs that appear only while paused. The panel scales with the mpv window and display HiDPI factor, inherits the configured mpv OSD font, and uses a bounded opaque background so text remains legible over video.

The header shows:

- `MPV Agent`;
- the configured backend;
- `Restricted` or `Full` for built-in provider backends;
- a Stop control with the configured stop shortcut while a request is active;
- a Close control with the configured toggle shortcut.

The header does not show an idle `Ready` label or duplicate request state. The configured `No backend` identity communicates an unavailable backend.

The body is a continuously scrollable transcript. Its message text is approximately the same visual size as the composer. Entry-kind labels sit directly above their message text with compact, consistent spacing. Content is clipped at the transcript viewport rather than hidden in whole-entry increments.

While a request is active, the bottom activity entry is labelled `Working` or `Stopping`. Its elapsed whole-second timer updates in place. The footer contains the focused composer and a shortcut hint that reflects the active request state. A compact accent-colored chevron marks the editable line; the header already identifies mpv-agent, so the composer does not repeat its name.

## Transcript Entries

The display transcript supports these structured entry kinds:

- `user`: a submitted prompt;
- `assistant`: the final user-facing backend response;
- `progress`: the current provider progress message;
- `tool`: an mpv gateway call and its accepted or rejected result;
- `error`: a user-facing failure;
- `system`: helper/runtime lifecycle boundaries;
- `approval`: a provider-neutral permission request and its terminal decision.

User and assistant entries are visually distinct. All backend-provided text is escaped before ASS rendering and treated as untrusted plain text. Markdown, syntax highlighting, images, and hidden chain-of-thought rendering are not part of the first GUI.

There is at most one mutable progress entry for the active request. A newer progress message replaces it, including elapsed-time heartbeats, rather than appending noise. Completing or failing the request removes the mutable progress entry and appends the final assistant or error entry.

Completed mutating mpv gateway calls appear under the non-actor label `Action`. A successful entry identifies the operation and bounded useful arguments once; a rejected entry also contains the bounded validation error. Read-only property calls remain diagnostic activity and do not create transcript entries, so an agent's immediate verification read does not make one mutation appear twice. The GUI must not imply that this is a complete record of provider-local file, shell, network, or reasoning activity.

The GUI retains at most 200 completed display entries, never evicting entries belonging to the active request. Eviction affects only display history and copied transcript text, not provider conversation memory.

If an unhealthy helper is replaced, the GUI appends a system boundary stating that the provider conversation was restarted before dispatching the new request.

## Composer

The script-owned composer accepts mpv Unicode key input, activates the platform IME while open, supports cursor movement and in-memory prompt history, and pastes through mpv's native clipboard.

- Enter submits the current draft.
- Shift+Enter inserts a newline.
- Ctrl+V and Meta+V paste clipboard text at the cursor.
- Up and Down navigate prompt history.
- The configured stop shortcut stops the active request.
- The configured toggle shortcut hides the panel while preserving the draft and cursor.
- Escape leaves the panel and any pending approval unchanged.
- Empty or whitespace-only drafts do not submit.

The composer starts at one line and grows upward as explicit or automatic wrapping is needed, up to four visible lines. Every line remains clipped to the panel and uses the same left edge after the accent chevron. Beyond four lines, the composer scrolls internally to keep the cursor visible and shows a proportional scrollbar; the transcript viewport yields the corresponding height while the composer grows.

Submitting appends a user entry and clears the composer. While a request is active, the user may edit a next draft, but Send is disabled and there is no implicit queue. An attempted submit while busy preserves the draft and active request.

## Scrolling And Focus

Mouse wheel and PageUp/PageDown scroll the transcript continuously. A proportional scrollbar appears at the right edge only when content exceeds the viewport; clicking above or below its thumb moves by one page. New activity follows the bottom only when the transcript was already at the bottom. Otherwise the current scroll position is preserved and a `New activity` marker is shown.

Clicking a transcript entry selects the whole entry. Clicking the composer returns focus to text input. Home and End move to the start or end of the transcript when transcript navigation is active.

Selection applies to a complete message. Arbitrary mouse-drag substring selection is not supported.

## Clipboard

The GUI uses mpv's native `clipboard/text` property and `update-clipboard` command. It does not invoke PowerShell, `xclip`, `wl-paste`, or another platform subprocess directly.

- The configured copy shortcut copies the selected transcript entry; when no entry is selected, it copies the entire current draft.
- A visible Copy action is available for the selected entry.
- The configured transcript-copy shortcut copies the retained conversation as plain UTF-8 text.
- Full-conversation copy includes user prompts, final assistant responses, errors, system boundaries, and completed tool results. Mutable progress heartbeats are excluded.

Copied transcript text uses stable human-readable labels and no ASS formatting. Clipboard unavailability or write failure creates a bounded inline error entry rather than an OSD message.

## Request States And Errors

Dispatch starts the elapsed timer and creates the mutable progress entry. Successful completion removes that activity entry and appends the final response. Backend, configuration, helper, validation, and execution failures append an error entry. A recoverable interruption of the private agent-tool polling channel keeps the request active, appends one bounded error entry while retrying, and appends a recovery boundary when polling succeeds again.

Closing the panel never cancels ordinary active work or decides a pending approval. Completion while closed updates the retained transcript silently; reopening shows the result or the still-pending approval. The visible `Stop` control and `mpv-agent-cancel` script message follow [08 — Controllable turns](08-controllable-turns.md).

At most one request runs per mpv instance, as specified in [01 — Session lifecycle](01-session-lifecycle.md).

## OSD Boundary

mpv-agent does not call `mp.osd_message` for its own prompt guidance, busy state, elapsed status, progress, completion, configuration errors, or helper failures. Diagnostic logging remains available through `mp.msg`. Validated media-control property and command mutations use mpv's normal `osd-auto` command feedback, matching equivalent interactive key bindings when mpv defines feedback for that operation.

The generic `mpv_show_osd` gateway operation remains available when an agent intentionally chooses an mpv OSD overlay to satisfy the user's media-control request. It is not an mpv-agent lifecycle or chat channel.

## Compatibility

The interactive GUI requires mpv 0.41 or newer and an active video OSD. Copy and paste additionally require a working native clipboard backend. Startup feature detection reports missing GUI prerequisites through diagnostic logging. Headless script-message requests may still run, but have no interactive GUI.

## Approvals

An active approval renders as a centered, opaque modal above a dimmed transcript and composer. The header remains visible. Underlying transcript text does not render through the modal.

The modal contains a title, bounded operation details, and `Approve once` and `Deny` actions. `Deny` is selected by default. Tab, Shift+Tab, Left, and Right change the highlighted action; Enter confirms it. The configured approval shortcuts approve once or deny directly. Escape leaves the approval pending. The modal displays these controls.

The panel opens when an approval arrives. Hiding and reopening it preserves the approval and its remaining timeout. Helper loss, cancellation, request timeout, or approval timeout resolves the request as denied. The completed transcript entry records the decision. Persistent, session-wide, and global approval actions are not offered.

The GUI is provider-agnostic. Adapters normalize Codex, Claude Code, and OpenCode approval events into [10 — Interactive approvals](10-interactive-approvals.md).
