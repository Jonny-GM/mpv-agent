# Contributing to mpv-agent

Thanks for helping make mpv-agent better.

## Before you start

mpv-agent requires Node.js 20 or newer. Interactive smoke tests also require mpv 0.41 or newer. Provider smoke tests use the corresponding installed CLI and its current authentication.

No dependency installation step is required.

## Product contract

The numbered documents in [docs/spec](docs/spec/README.md) define externally observable behavior. Update the owning specification in the same change whenever you change an API, configuration option, default, user interaction, protocol, installed file, or documented workflow.

Internal refactors, tests, logs, and performance changes that preserve behavior do not need a specification edit.

Keep specifications decisive:

- describe current behavior in the present tense
- place each decision in one owning document
- link to another specification instead of restating its rules
- separate rationale from the rule it explains
- do not add placeholders or speculative behavior

## Development workflow

Run the deterministic suite:

```sh
node scripts/run-tests.js
```

Run the real-mpv smoke test for GUI, clipboard, helper lifecycle, and script-message behavior:

```sh
node scripts/mpv-smoke.js
node scripts/mpv-smoke.js --ask-access
```

Set `MPV=/path/to/mpv` when the executable is not on `PATH`.

Provider smoke tests are opt-in because they use provider accounts and may incur cost:

```sh
node scripts/provider-smoke.js codex
node scripts/provider-smoke.js claude
node scripts/provider-smoke.js opencode
```

## Change design

Prefer the smallest coherent contract and implementation.

- Keep provider adapters explicit; share transport primitives, not provider semantics.
- Keep safety limits and configuration vocabulary centralized.
- Preserve the single-file Lua installation artifact unless a new packaging design clearly reduces total complexity.
- Do not retain obsolete aliases, migrations, tests, or documentation unless a released compatibility promise requires them.
- Avoid unrelated formatting or cleanup in focused fixes.

## Pull requests

Explain:

- what changed
- why it changed
- which externally visible behavior changed, if any
- which checks you ran

Do not include credentials, provider transcripts, private media paths, session files, or generated workspaces.
