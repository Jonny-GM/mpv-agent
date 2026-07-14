# Security policy

mpv-agent sits between AI providers, local files, and a running media player. Please report security problems privately.

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/Jonny-GM/mpv-agent/security/advisories/new). Include:

- the affected version or commit
- the operating system and mpv version
- the configured backend and access modes
- a minimal reproduction
- the expected and observed authority boundary
- any relevant logs with credentials, tokens, media paths, and personal data removed

Do not open a public issue for an unpatched vulnerability.

## Security boundaries

Reports are especially useful when they involve:

- bypassing Lua validation for an mpv mutation
- crossing between independent mpv sessions
- unauthorized access through the private helper channel
- escaping `agent_access=restricted`
- executing a denied or timed-out approval
- exposing credentials through configuration, manifests, logs, or model-visible context
- treating media-derived text as trusted instructions

`agent_access=unrestricted` intentionally grants the selected provider broad command, filesystem, and network authority as the current operating-system user. Activity permitted by that explicit setting is not a sandbox escape. Provider or operating-system vulnerabilities remain in scope when mpv-agent configures or exposes them incorrectly.

## Supported versions

Before 1.0, only the current `main` branch receives security fixes. Beginning with 1.0, the latest release line will receive fixes; older release support will be stated in release notes when applicable.
