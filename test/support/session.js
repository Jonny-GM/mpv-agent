import { fetchToolRequest } from "../../src/session-client.js";

export const BACKEND_BY_ADAPTER = {
  "codex-cli": "codex",
  "claude-code": "claude",
  opencode: "opencode",
};

export const PROVIDER_ADAPTERS = Object.freeze(Object.keys(BACKEND_BY_ADAPTER));

export function request(id, prompt) {
  return {
    type: "user_request",
    request_id: id,
    prompt,
    context: {},
    options: { timeout_sec: 5 },
    allowed_actions: ["show_osd"],
  };
}

export function fixtureCommands(fixture) {
  return Object.fromEntries(PROVIDER_ADAPTERS.map((adapter) => [
    adapter,
    { executable: process.execPath, args: [fixture] },
  ]));
}

export async function fetchRequestType(sessionFile, requestId, type, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let response;
  while (Date.now() < deadline) {
    response = await fetchToolRequest({
      sessionFile,
      requestId,
      timeoutMs: Math.min(1000, Math.max(100, deadline - Date.now())),
    });
    if (response.type === type) return response;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${type}; last response was ${response?.type ?? "none"}.`);
}

export async function fetchProgressContaining(sessionFile, requestId, expected, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let response;
  while (Date.now() < deadline) {
    response = await fetchToolRequest({
      sessionFile,
      requestId,
      timeoutMs: Math.min(1000, Math.max(100, deadline - Date.now())),
    });
    if (response.type === "agent_progress" && response.message.includes(expected)) return response;
  }
  throw new Error(`Timed out waiting for progress containing '${expected}'.`);
}

export function providerRequest(adapter, id, prompt, pause = false, extraOptions = {}) {
  return {
    type: "user_request",
    request_id: id,
    prompt,
    context: { pause, properties: { pause } },
    options: {
      backend: BACKEND_BY_ADAPTER[adapter],
      timeout_sec: 5,
      max_actions: 5,
      ...extraOptions,
    },
    allowed_actions: ["show_osd", "set_property", "command"],
  };
}
