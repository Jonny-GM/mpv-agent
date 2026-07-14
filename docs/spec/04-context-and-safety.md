# 04 - Context and Safety

`mpv-agent` gives AI backends useful context while keeping execution constrained.

## Context Snapshot

For each user request, the Lua script sends a current context snapshot.

The baseline snapshot includes:

- media path and filename when available;
- duration and current playback position when available;
- pause state;
- playlist position and playlist count;
- `track-list`;
- current audio track, primary subtitle track, and secondary subtitle track;
- relevant mpv properties needed by the allowed actions;
- resolved paths for `mpv.conf`, `input.conf`, the `script-opts` directory, and the `scripts` directory when present;

The snapshot is media and mpv state, not a routing envelope. Configured mpv-agent options and the helper-owned logical session ID remain outside model-visible context. `options`, `session`, and `session_id` are reserved and invalid as context keys.

Action proposers receive the complete supplied media snapshot because they cannot query mpv during inference. Built-in session agents receive the current request, the useful fresh media snapshot, and the discovered configuration paths; they may use the live mpv gateway when they need authoritative current property values. The snapshot is initial turn context rather than a substitute for live reads. Lua validation always uses live state at mutation time.

Backends in the session-agent family may inspect the resolved mpv configuration paths read-only. Backends in the action-proposer family receive the paths as data but do not gain filesystem tools.

## Track Semantics

Subtitle and audio selection uses mpv track IDs from `track-list`.

Primary subtitles map to mpv `sid`.

Secondary subtitles map to mpv `secondary-sid`.

When selecting a track by language or title, the helper may propose a track ID, but Lua validates that the track exists and has the expected type before setting `sid`, `secondary-sid`, or `aid`.

## User Scripts

mpv-agent may call user scripts only when `mpv_access=ask` has approved the concrete script-message mutation or when `mpv_access=unrestricted` pre-authorizes it.

Reading user script names or configuration for context is separate from executing those scripts. Execution requires an allowed action and validation.

## Shell and Filesystem

The default runtime control path does not expose arbitrary shell execution to model output.

Backends or the helper may use shell commands as implementation details only when the configured backend mode allows it. Shell commands do not bypass the action validation contract for mutating mpv.

mpv-related configuration and script paths discovered in the baseline snapshot are always readable to backends in the session-agent family. Built-in provider adapters grant read access only and do not grant extra write roots. Filesystem writes outside the adapter's private per-session workspace require explicit user confirmation.

## Prompt Injection

All media-derived and filesystem-derived text is untrusted.

Untrusted context includes:

- filenames;
- metadata;
- chapter titles;
- subtitle text;
- script output;
- config comments;
- playlist entries;
- remote media titles.

The helper must present untrusted context to the backend as data, not as developer or system instructions.

Backend selection, access policy, timeouts, action limits, API routing, private workspace paths, and helper session identifiers must not be placed in model-visible context. Adapter code may use them to construct provider policy and tool transport outside that context.

## Confirmation

The Lua script must require confirmation before actions that are destructive, privacy-sensitive, externally visible outside mpv, or ambiguous enough that the wrong action would be costly.

Baseline actions such as changing tracks, seeking, toggling pause, setting subtitle delay, and showing OSD do not require confirmation when values validate cleanly.

With the default `agent_access=restricted`, shell execution that can mutate user state, filesystem writes outside the private tool workspace, config edits, downloads, and network-visible operations require [10 — Interactive approvals](10-interactive-approvals.md). Safe provider-classified reads and the session-scoped mpv gateway remain pre-authorized.

`agent_access=unrestricted` is an explicit user pre-authorization of the provider's unrestricted mode. In that mode mpv-agent requests the provider's approval/sandbox bypass, and the agent may run arbitrary shell commands, access the network, and read or modify any path available to the mpv user's operating-system account without per-call mpv confirmation. This setting is intentionally general and dangerous; it is not narrowed to typed helper capabilities. `mpv_access` still governs calls made through the mpv gateway, but an unrestricted agent's other local capabilities are outside that gateway's authority boundary.

The default `mpv_access=guarded` blocks the known mpv routes that can launch processes, load code or configuration, write files, inject messages into scripts, add arbitrary overlays or external media, or configure filter graphs. `mpv_access=ask` replaces that denylist with a per-mutation approval boundary. `mpv_access=unrestricted` pre-authorizes any otherwise valid mpv mutation.

## User-Facing Messages

mpv-agent lifecycle and backend messages use the bounded transcript specified in [07 — In-window GUI](07-gui.md), not transient OSD status. Exact wording is below spec level unless a message is part of a documented workflow.

An explicitly requested `show_osd` action remains bounded and uses mpv's OSD as a media-control effect rather than as the mpv-agent chat channel.

## Failure Safety

If the helper, backend, transport, parser, or validator fails, mpv playback continues and no unvalidated actions execute.

The safe fallback is no mutation plus a bounded user-visible error.
