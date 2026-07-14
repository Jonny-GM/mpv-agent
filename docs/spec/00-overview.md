# 00 - Overview

`mpv-agent` provides natural-language automation for a running mpv instance.

The user invokes the mpv script from inside mpv, enters a request such as `set secondary subs to Russian`, and the project handles that request through one of two internal behavioral families:

- an `mpv-action-proposer`, which proposes mpv actions from the prompt and context it is given;
- an `mpv-session-agent`, which can use mpv access as one tool among other session-local tools while working toward an mpv-related goal.

## Product Boundary

`mpv-agent` is:

- an mpv user script that owns the in-player UI, context collection, lifecycle, validation, and execution;
- a per-session helper agent that reasons about the current mpv window/session;
- an internal adapter layer for action proposers, API providers, command integrations, and built-in provider agents;
- a constrained automation system for playback, tracks, subtitles, scripts, and local mpv-related workflow.

`mpv-agent` is not:

- a global background daemon shared by every mpv window;
- a remote-control server for mpv;
- a general chatbot inside mpv;
- an unrestricted shell or raw mpv IPC channel controlled directly by model output.

The reason is locality and safety: each mpv window should have one clear agent, one clear context, and one clear executor.

## Components

The product components are:

- [`mpv-agent.lua`](../../mpv-agent.lua), the mpv script entry point;
- the private per-session helper process;
- [`script-opts/mpv-agent.conf`](../../script-opts/mpv-agent.conf), the mpv script configuration file;
- provider-specific and command-specific adapters behind the helper.

## Vocabulary

The project uses these terms consistently:

- **backend** means one public `backend=` configuration value: `none`, `codex`, `claude`, `opencode`, `openai-api`, or `custom-action`;
- **family** means one internal behavioral contract: `mpv-action-proposer` or `mpv-session-agent`;
- **adapter** means the internal implementation selected by a backend, such as `codex-cli` or `openai-responses`;
- **built-in provider backend** means the public `codex`, `claude`, or `opencode` backend;
- **provider runtime** and **provider conversation** mean the provider-owned process/protocol state and conversation used by a built-in provider adapter.

Family and adapter identifiers are not configuration values. “Native” is reserved for mpv or operating-system concepts such as mpv native properties, native clipboard support, and the optional native mpv JSON IPC transport.

Internal module names can change without a spec update. The Lua script name and configuration path are user-facing and require a spec update if changed.

## Default Architecture

The default architecture is:

```text
mpv instance
  -> mpv-agent.lua
     -> private per-session channel
        -> mpv-agent helper
           -> configured AI backend
```

The Lua script is the only default component allowed to mutate the running mpv instance.

For backends in the `mpv-action-proposer` family, the adapter proposes actions; the Lua script validates and executes them.

For backends in the `mpv-session-agent` family, mpv access is exposed as a controlled session tool. The agent may call that tool during its work, but mpv mutation still passes through the Lua-owned validation and execution boundary.

The baseline control contract is script-owned execution. mpv-agent does not expose a native JSON IPC control mode.

## Observable Behavior

The spec covers behavior visible to users, backend authors, script integrators, and operators:

- invocation and session lifecycle;
- configuration names, defaults, and accepted values;
- prompt/request schema and response/action schema;
- allowed mpv actions and validation behavior;
- internal adapter input/output;
- safety rules, confirmations, and failure behavior.

Log wording, internal file layout, implementation language, and test scaffolding are below spec level unless they change the behavior above.
