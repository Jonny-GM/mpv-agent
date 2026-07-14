# mpv-agent

Control mpv in plain language. mpv-agent keeps one AI conversation per player window and validates playback actions before they reach mpv.

Try things like:

- “set bottom subs to english and top subs to spanish, and set both to 0.3s delay”
- “download hungarian subs”
- “switch to my speakers and use the 5.1 track”
- “i’m on my hdr monitor, set the tonemapping and colorspace accordingly”

![mpv-agent setting English and Spanish subtitle tracks in Big Buck Bunny](docs/assets/conversation-panel.webp)

_Big Buck Bunny © Blender Foundation, licensed under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)._

## Requirements

- mpv 0.41 or newer
- Node.js 20 or newer
- Either a supported CLI (Codex, Claude Code, or OpenCode) or an OpenAI-compatible Responses API endpoint, including local/self-hosted ones

Windows, Linux, and macOS are supported.

## Install

Windows PowerShell:

```powershell
irm https://raw.githubusercontent.com/Jonny-GM/mpv-agent/v1.0.0/install.ps1 | iex
```

Linux or macOS:

```sh
curl -fsSL https://raw.githubusercontent.com/Jonny-GM/mpv-agent/v1.0.0/install.sh | bash
```

## Configure

New installations start with `backend=none`. Edit the installed `script-opts/mpv-agent.conf` to select a backend. The [example configuration](script-opts/mpv-agent.conf) lists every setting, accepted value, default, and customizable panel shortcut.

mpv-agent supports two backend models:

- **Session agents:** `codex`, `claude`, and `opencode` retain a provider conversation for the lifetime of the mpv window and can use provider tools subject to `agent_access`.
- **Action proposers:** `openai-api` and `custom-action` handle each request independently and return a bounded action plan for Lua to validate. They have no retained agent conversation.

`opencode` can use hosted or [local models through Ollama](https://opencode.ai/docs/providers/#ollama). `openai-api` can use OpenAI, [OpenRouter](https://openrouter.ai/docs/api/api-reference/responses/create-responses), or a local/self-hosted [vLLM](https://docs.vllm.ai/en/stable/api/vllm/entrypoints/openai/responses/protocol/) server. Requests and playback metadata go to the provider you select; media contents are not included in that context.

For security, `agent_access` controls a session agent's shell, filesystem, network, and tool authority. `mpv_access` controls what the Lua gateway accepts and whether mutations need approval. `restricted` plus `guarded` is the recommended starting point; see the [configuration specification](docs/spec/05-configuration.md) for the complete boundaries.

### Personal instructions

Add provider-neutral preferences to:

```text
script-opts/mpv-agent/instructions.md
```

For example, you can specify preferred subtitle languages or response style. A [starter instructions file](script-opts/mpv-agent/instructions.md) is provided to copy or adapt; updates never overwrite your installed file.

## Use

Press `Ctrl+A` to open or hide the panel. The panel shows the relevant controls as you work. The toggle and other mpv-agent shortcuts are customizable in `mpv-agent.conf`; `key_toggle` changes the default panel shortcut.

Other mpv scripts and `input.conf` bindings can submit requests with:

```text
script-message mpv-agent-ask "set secondary subs to Russian"
```

## Update or diagnose

Run the installer again to update while preserving configuration and personal instructions.

From a local checkout:

```sh
node scripts/setup.js update
node scripts/setup.js doctor
```

## Development

```sh
node scripts/run-tests.js
node scripts/mpv-smoke.js
node scripts/mpv-smoke.js --ask-access
```

Authenticated provider checks are available through `node scripts/provider-smoke.js <codex|claude|opencode>` and use the provider's current login.

The documents in [docs/spec](docs/spec/README.md) define externally observable behavior. See [CONTRIBUTING.md](CONTRIBUTING.md) for development guidance and [SECURITY.md](SECURITY.md) for private vulnerability reporting.

## License

[MIT](LICENSE)
