import assert from "node:assert/strict";
import test from "node:test";
import {
  BACKENDS,
  configurationError,
  effectiveBackendOptions,
  requestTimeoutMs,
  resolveBackend,
} from "../src/config.js";

test("public backends map to the specified internal family and adapter", () => {
  assert.deepEqual(BACKENDS, [
    "none", "codex", "claude", "opencode", "openai-api", "custom-action",
  ]);
  assert.deepEqual(
    Object.fromEntries(BACKENDS.map((name) => {
      const backend = resolveBackend({ backend: name });
      return [name, `${backend.family}/${backend.adapter}`];
    })),
    {
      none: "mpv-action-proposer/none",
      codex: "mpv-session-agent/codex-cli",
      claude: "mpv-session-agent/claude-code",
      opencode: "mpv-session-agent/opencode",
      "openai-api": "mpv-action-proposer/openai-responses",
      "custom-action": "mpv-action-proposer/action-plan-command",
    },
  );
});

test("backend timeout defaults align with internal families", () => {
  for (const backend of ["codex", "claude", "opencode"]) {
    assert.equal(requestTimeoutMs({ backend }), 120000);
  }
  for (const backend of ["none", "openai-api", "custom-action"]) {
    assert.equal(requestTimeoutMs({ backend }), 30000);
  }
  assert.equal(requestTimeoutMs({ backend: "codex", timeout_sec: 7 }), 7000);
});

test("configuration rejects invalid values instead of silently defaulting", () => {
  assert.equal(configurationError({}), "");
  assert.match(configurationError({ backend: "missing" }), /Unknown backend/);
  assert.match(configurationError({ backend: "codex", helper_path: "node" }), /Unknown configuration option: helper_path/);
  assert.match(configurationError({ backend: "codex", agent_access: "maybe" }), /agent_access/);
  assert.match(configurationError({ backend: "codex", mpv_access: "maybe" }), /mpv_access/);
  assert.match(configurationError({ backend: "openai-api", agent_access: "unrestricted" }), /built-in provider/);
  assert.equal(configurationError({ backend: "openai-api", mpv_access: "unrestricted" }), "");
  assert.match(configurationError({ backend: "codex", timeout_sec: "0" }), /timeout_sec/);
  assert.match(configurationError({ backend: "codex", max_actions: "many" }), /max_actions/);
  assert.match(configurationError({ backend: "codex", key_toggle: "" }), /key_toggle/);
  assert.match(configurationError({
    backend: "codex", key_toggle: "Ctrl+x", key_stop: "ctrl+X",
  }), /conflicts with key_toggle/);
  assert.equal(configurationError({ backend: "codex", key_toggle: "none", key_stop: "none" }), "");
  assert.match(configurationError({ backend: "custom-session" }), /Unknown backend/);
  assert.match(configurationError({ backend: "openai-api", openai_base_url: "file:///tmp" }), /HTTP/);
});

test("effective options apply only documented defaults", () => {
  assert.deepEqual(effectiveBackendOptions({ backend: "codex", timeout_sec: "", max_actions: "" }), {
    backend: "codex",
    timeout_sec: 120,
    max_actions: 5,
    agent_access: "restricted",
    mpv_access: "guarded",
  });
});
