export const BACKEND_DEFINITIONS = Object.freeze({
  none: Object.freeze({ family: "mpv-action-proposer", adapter: "none", timeoutSec: 30 }),
  codex: Object.freeze({
    family: "mpv-session-agent", adapter: "codex-cli", command: "codex", timeoutSec: 120, builtinProvider: true,
  }),
  claude: Object.freeze({
    family: "mpv-session-agent", adapter: "claude-code", command: "claude", timeoutSec: 120, builtinProvider: true,
  }),
  opencode: Object.freeze({
    family: "mpv-session-agent", adapter: "opencode", command: "opencode", timeoutSec: 120, builtinProvider: true,
  }),
  "openai-api": Object.freeze({ family: "mpv-action-proposer", adapter: "openai-responses", timeoutSec: 30 }),
  "custom-action": Object.freeze({ family: "mpv-action-proposer", adapter: "action-plan-command", timeoutSec: 30 }),
});

export const BACKENDS = Object.freeze(Object.keys(BACKEND_DEFINITIONS));
export const BUILTIN_PROVIDER_BACKENDS = Object.freeze(
  BACKENDS.filter((name) => BACKEND_DEFINITIONS[name].builtinProvider),
);
export const SHORTCUT_DEFAULTS = Object.freeze({
  key_toggle: "Ctrl+a",
  key_stop: "Ctrl+s",
  key_copy: "Ctrl+c",
  key_copy_transcript: "Ctrl+Shift+c",
  key_approve: "Ctrl+ENTER",
  key_deny: "Ctrl+ESC",
});
export const SHORTCUT_KEYS = Object.freeze(Object.keys(SHORTCUT_DEFAULTS));
export const CONFIG_KEYS = Object.freeze([
  "enabled",
  "backend",
  "agent_access",
  "mpv_access",
  "custom_command",
  "timeout_sec",
  "max_actions",
  "openai_model",
  "openai_base_url",
  "openai_api_key_env",
  ...SHORTCUT_KEYS,
]);

const CONFIG_KEY_SET = new Set(CONFIG_KEYS);

export function resolveBackend(options = {}) {
  const name = options.backend ?? "none";
  const definition = BACKEND_DEFINITIONS[name];
  return definition ? { name, ...definition } : { name, family: "unsupported", adapter: name, timeoutSec: 30 };
}

export function effectiveBackendOptions(options = {}) {
  const backend = resolveBackend(options);
  return {
    ...options,
    backend: backend.name,
    agent_access: options.agent_access ?? "restricted",
    mpv_access: options.mpv_access ?? "guarded",
    timeout_sec: positiveInteger(options.timeout_sec, backend.timeoutSec),
    max_actions: positiveInteger(options.max_actions, 5),
  };
}

export function requestTimeoutMs(options = {}) {
  const backend = resolveBackend(options);
  return positiveInteger(options.timeout_sec, backend.timeoutSec) * 1000;
}

export function configurationError(options = {}) {
  const unknown = Object.keys(options).filter((key) => !CONFIG_KEY_SET.has(key)).sort();
  if (unknown.length > 0) {
    return `Unknown configuration option${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}.`;
  }
  const backend = options.backend ?? "none";
  const agentAccess = options.agent_access ?? "restricted";
  const mpvAccess = options.mpv_access ?? "guarded";
  if (!BACKEND_DEFINITIONS[backend]) return `Unknown backend '${backend}'.`;
  if (agentAccess !== "restricted" && agentAccess !== "unrestricted") {
    return `agent_access must be 'restricted' or 'unrestricted', got '${agentAccess}'.`;
  }
  if (agentAccess === "unrestricted" && !BACKEND_DEFINITIONS[backend].builtinProvider) {
    return `agent_access=unrestricted is only valid for built-in provider backends; backend '${backend}' has no agent permission mode.`;
  }
  if (mpvAccess !== "guarded" && mpvAccess !== "ask" && mpvAccess !== "unrestricted") {
    return `mpv_access must be 'guarded', 'ask', or 'unrestricted', got '${mpvAccess}'.`;
  }
  if (backend === "custom-action" && !String(options.custom_command ?? "").trim()) {
    return `custom_command is required when backend=${backend}.`;
  }
  if (!unsetNumber(options.timeout_sec) && !isPositiveInteger(options.timeout_sec)) {
    return "timeout_sec must be a positive integer when configured.";
  }
  if (!unsetNumber(options.max_actions) && !isPositiveInteger(options.max_actions)) {
    return "max_actions must be a positive integer when configured.";
  }
  if (options.enabled !== undefined && options.enabled !== "yes" && options.enabled !== "no") {
    return "enabled must be 'yes' or 'no'.";
  }
  const assignedShortcuts = new Map();
  for (const key of SHORTCUT_KEYS) {
    const value = String(options[key] ?? SHORTCUT_DEFAULTS[key]).trim();
    if (!value) return `${key} must be an mpv key expression or 'none'.`;
    if (value.toLowerCase() === "none") continue;
    const normalized = value.toLowerCase();
    if (assignedShortcuts.has(normalized)) {
      return `${key} conflicts with ${assignedShortcuts.get(normalized)}; configured shortcuts must be distinct.`;
    }
    assignedShortcuts.set(normalized, key);
  }
  if (backend === "openai-api") {
    if (options.openai_model !== undefined && !String(options.openai_model).trim()) {
      return "openai_model must be non-empty.";
    }
    if (options.openai_base_url !== undefined) {
      try {
        const url = new URL(String(options.openai_base_url));
        if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("protocol");
      } catch {
        return "openai_base_url must be an HTTP or HTTPS URL.";
      }
    }
    if (options.openai_api_key_env !== undefined && !String(options.openai_api_key_env).trim()) {
      return "openai_api_key_env must be non-empty.";
    }
  }
  return "";
}

function unsetNumber(value) {
  return value === undefined || value === null || value === "";
}

function isPositiveInteger(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0;
}

function positiveInteger(value, fallback) {
  return isPositiveInteger(value) ? Number(value) : fallback;
}
