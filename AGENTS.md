# Working on mpv-agent

Guidance for agents (and humans) making changes here.

## Move Fast Before Release

mpv-agent has no release yet. Prefer the simplest coherent code and contract, even when that means a breaking change. Do not add compatibility aliases, migration layers, deprecated paths, or retained obsolete tests and documentation unless the maintainer explicitly asks for compatibility. Replace the old design completely and remove the superseded surface.

## The Spec Is Load-Bearing

`docs/spec/` is the project's contract, not documentation written after the fact. The rule:

Any change to externally observable behavior lands in the same PR as a spec update. If the spec and the code disagree, that is a bug in one of them: decide which, and fix that one.

Externally observable means any behavior a user, client, integration, or operator can observe from outside the implementation. This includes APIs, command-line flags, configuration, default behavior, user-visible error handling, protocol semantics, persistence formats, and documented workflows.

Below spec level, change freely with no spec edit needed:

- Log output: messages, levels, fields. Logging is for humans debugging, not a contract. The existence of a debug or verbose mode may be spec-worthy; what it prints usually is not.
- Internal refactors, test infrastructure, CI mechanics, install scripts.
- Performance work that does not change contracts or defaults.

When unsure, err toward updating the spec: a one-line spec edit is cheap, and a reader discovering unspecced behavior is expensive.

## Spec Style

Specs contain decisions, not open questions. When a choice comes up, make the call or ask the maintainer, then write down the outcome and the one-sentence why. No `TBD` sections.

Keep each document's scope clear. The overview describes boundaries and principles; numbered specs describe their own layer. New surface area should get a new numbered doc.
