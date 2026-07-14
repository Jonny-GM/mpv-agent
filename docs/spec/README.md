# mpv-agent specifications

These documents define mpv-agent’s externally observable behavior. Each topic has one owning specification; other documents link to it instead of duplicating its rules.

| Specification | Owns |
| --- | --- |
| [00 — Overview](00-overview.md) | Product boundary, vocabulary, and architecture |
| [01 — Session lifecycle](01-session-lifecycle.md) | Helper lifetime, conversation scope, warmup, and backend switching |
| [02 — Control protocol](02-control-protocol.md) | Request, response, action, validation, and execution schemas |
| [03 — Backends](03-backends.md) | Public backend mapping and backend-family contracts |
| [04 — Context and safety](04-context-and-safety.md) | Context snapshot, trust boundaries, and authority model |
| [05 — Configuration](05-configuration.md) | Configuration keys, values, defaults, and interactions |
| [06 — Built-in provider adapters](06-builtin-provider-adapters.md) | Provider-specific runtime and permission mappings |
| [07 — In-window GUI](07-gui.md) | Panel layout, transcript, composer, clipboard, and visible states |
| [08 — Controllable turns](08-controllable-turns.md) | Cancellation and timeout behavior |
| [09 — Installation and diagnostics](09-installation-and-diagnostics.md) | Bootstrap, installed files, update, discovery, and doctor |
| [10 — Interactive approvals](10-interactive-approvals.md) | Approval request schema, decision policy, and lifecycle |

## Writing rules

- Describe current behavior in the present tense.
- State one behavioral decision per sentence.
- Use `must` for obligations imposed on adapters or integrations; use direct present tense for product behavior.
- Put rationale in a separate sentence after the decision.
- Link to the owning specification instead of repeating its contract.
- Do not record future possibilities, removed designs, or unresolved questions.
- Update the specification in the same change as the observable behavior.
