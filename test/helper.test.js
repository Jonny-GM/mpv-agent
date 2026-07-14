import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";
import { handleRequest } from "../src/helper.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function baseRequest(overrides = {}) {
  return {
    type: "user_request",
    request_id: "req-1",
    prompt: "set secondary subs to Russian",
    context: {},
    options: { backend: "codex", timeout_sec: 5 },
    allowed_actions: ["show_osd", "set_property", "command"],
    ...overrides,
  };
}

test("the default backend returns a safe no-action plan", async () => {
  const response = await handleRequest(baseRequest({ options: { timeout_sec: 5 } }));

  assert.equal(response.type, "action_plan");
  assert.equal(response.request_id, "req-1");
  assert.equal(response.actions.length, 0);
  assert.equal(response.error, true);
  assert.match(response.message, /not configured/);
});

test("an unknown backend is rejected", async () => {
  const response = await handleRequest(baseRequest({ options: { backend: "missing" } }));
  assert.equal(response.actions.length, 0);
  assert.equal(response.error, true);
  assert.match(response.message, /Unknown backend/);
});

test("custom-action uses custom_command", async () => {
  const fixture = join(__dirname, "fixtures", "good-backend.js");
  const response = await handleRequest(baseRequest({
    options: {
      backend: "custom-action",
      custom_command: `"${process.execPath}" "${fixture}"`,
      timeout_sec: 5,
    },
  }));
  assert.equal(response.message, "handled: set secondary subs to Russian");
  assert.equal(response.error, undefined);
  assert.equal(response.actions[0].type, "show_osd");
});

test("custom-action requires custom_command", async () => {
  const response = await handleRequest(baseRequest({ options: { backend: "custom-action" } }));
  assert.match(response.message, /custom_command/);
  assert.deepEqual(response.actions, []);
});

test("a public backend rejects an unknown agent access policy", async () => {
  const response = await handleRequest(baseRequest({
    options: { backend: "codex", agent_access: "prompt" },
  }));
  assert.match(response.message, /agent_access must be 'restricted' or 'unrestricted'/);
  assert.deepEqual(response.actions, []);
});

test("unrestricted agent access is rejected when the backend has no built-in provider permission mode", async () => {
  const response = await handleRequest(baseRequest({
    options: { backend: "openai-api", agent_access: "unrestricted" },
  }));
  assert.match(response.message, /only valid for built-in provider backends/);
  assert.deepEqual(response.actions, []);
});

test("mpv access policy applies to action proposers", async () => {
  const response = await handleRequest(baseRequest({
    options: { backend: "openai-api", mpv_access: "unrestricted" },
  }));
  assert.doesNotMatch(response.message, /mpv_access|permission mode/);
});

test("built-in providers require the persistent session helper", async () => {
  const response = await handleRequest(baseRequest({ options: { backend: "codex" } }));
  assert.match(response.message, /persistent session helper/);
  assert.deepEqual(response.actions, []);
});

test("custom action backend rejects malformed JSON safely", async () => {
  const fixture = join(__dirname, "fixtures", "bad-json-backend.js");
  const response = await handleRequest(baseRequest({
    options: { backend: "custom-action", custom_command: `"${process.execPath}" "${fixture}"`, timeout_sec: 5 },
  }));

  assert.equal(response.actions.length, 0);
  assert.match(response.message, /malformed JSON/);
});

test("custom action backend rejects structurally malformed action plans", async () => {
  const fixture = join(__dirname, "fixtures", "malformed-plan-backend.js");
  const response = await handleRequest(baseRequest({
    options: { backend: "custom-action", custom_command: `"${process.execPath}" "${fixture}"`, timeout_sec: 5 },
  }));

  assert.equal(response.actions.length, 0);
  assert.match(response.message, /type must be 'action_plan'/);
});

test("custom action backend rejects disallowed action types", async () => {
  const fixture = join(__dirname, "fixtures", "disallowed-backend.js");
  const response = await handleRequest(baseRequest({
    options: { backend: "custom-action", custom_command: `"${process.execPath}" "${fixture}"`, timeout_sec: 5 },
  }));

  assert.equal(response.actions.length, 0);
  assert.match(response.message, /disallowed action 'run_shell'/);
});

test("invalid protocol request throws", async () => {
  await assert.rejects(
    () => handleRequest({}),
    /request.type must be 'user_request'/,
  );
});

test("internal routing fields are rejected inside provider context", async () => {
  await assert.rejects(
    () => handleRequest(baseRequest({ context: { options: { backend: "codex" } } })),
    /reserved for internal routing/,
  );
});
