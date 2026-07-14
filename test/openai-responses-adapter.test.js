import assert from "node:assert/strict";
import test from "node:test";
import { buildResponsesRequest, runOpenAiResponsesAdapter } from "../src/openai-responses-adapter.js";
import { handleRequest } from "../src/helper.js";

function request(overrides = {}) {
  return {
    type: "user_request",
    request_id: "req-openai",
    prompt: "pause",
    context: {},
    options: { backend: "openai-api", timeout_sec: 5, max_actions: 3, openai_model: "gpt-test" },
    allowed_actions: ["set_property", "command", "show_osd"],
    ...overrides,
  };
}

test("builds a Responses API request with structured output schema", () => {
  const body = buildResponsesRequest(request(), "gpt-test", request().options, "Prefer concise replies.");

  assert.equal(body.model, "gpt-test");
  assert.equal(body.text.format.type, "json_schema");
  assert.equal(body.text.format.strict, true);
  assert.equal(body.text.format.schema.required.includes("actions"), true);
  assert.equal(body.text.format.schema.properties.actions.maxItems, 3);
  assert.match(body.input[0].content[0].text, /untrusted data/);
  assert.match(body.input[0].content[0].text, /Prefer concise replies/);
  assert.match(body.input[1].content[0].text, /"request":"pause"/);
  assert.doesNotMatch(body.input[1].content[0].text, /openai_model|timeout_sec/);
});

test("provider fails safely when API key is missing", async () => {
  const previous = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;

  try {
    const result = await runOpenAiResponsesAdapter(request(), request().options, async () => {
      throw new Error("fetch should not run");
    });

    assert.equal(result.ok, false);
    assert.match(result.message, /Missing OpenAI API key/);
  } finally {
    restoreEnv("OPENAI_API_KEY", previous);
  }
});

test("provider parses output_text action plans", async () => {
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "test-key";

  try {
    const calls = [];
    const result = await runOpenAiResponsesAdapter(request(), request().options, async (url, init) => {
      calls.push({ url, init });
      return response(200, {
        output_text: JSON.stringify({
          type: "action_plan",
          message: "Pausing playback.",
          actions: [{ type: "set_property", property: "pause", value: true }],
        }),
      });
    });

    assert.equal(result.ok, true);
    assert.equal(calls[0].url, "https://api.openai.com/v1/responses");
    assert.equal(calls[0].init.headers.Authorization, "Bearer test-key");
    assert.deepEqual(result.actionPlan.actions, [
      { type: "set_property", property: "pause", value: true },
    ]);
  } finally {
    restoreEnv("OPENAI_API_KEY", previous);
  }
});

test("provider parses message content text action plans", async () => {
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "test-key";

  try {
    const result = await runOpenAiResponsesAdapter(request(), request().options, async () => response(200, {
      output: [
        {
          content: [
            {
              type: "output_text",
              text: JSON.stringify({
                type: "action_plan",
                message: "OSD.",
                actions: [{ type: "show_osd", message: "hello" }],
              }),
            },
          ],
        },
      ],
    }));

    assert.equal(result.ok, true);
    assert.deepEqual(result.actionPlan.actions, [
      { type: "show_osd", message: "hello" },
    ]);
  } finally {
    restoreEnv("OPENAI_API_KEY", previous);
  }
});

test("provider reports HTTP errors safely", async () => {
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "test-key";

  try {
    const result = await runOpenAiResponsesAdapter(request(), request().options, async () => response(401, {
      error: { message: "bad key" },
    }));

    assert.equal(result.ok, false);
    assert.match(result.message, /HTTP 401/);
    assert.match(result.diagnostic, /bad key/);
  } finally {
    restoreEnv("OPENAI_API_KEY", previous);
  }
});

test("helper routes openai-responses adapter through validation normalization", async () => {
  const previousKey = process.env.OPENAI_API_KEY;
  const previousFetch = globalThis.fetch;
  process.env.OPENAI_API_KEY = "test-key";
  globalThis.fetch = async () => response(200, {
    output_text: JSON.stringify({
      type: "action_plan",
      message: "No shell.",
      actions: [{ type: "run_shell", command: "echo nope" }],
    }),
  });

  try {
    const result = await handleRequest(request({
      options: { backend: "openai-api", timeout_sec: 5, max_actions: 3, openai_model: "gpt-test" },
    }));

    assert.equal(result.actions.length, 0);
    assert.match(result.message, /disallowed action 'run_shell'/);
  } finally {
    restoreEnv("OPENAI_API_KEY", previousKey);
    globalThis.fetch = previousFetch;
  }
});

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(body);
    },
  };
}

function restoreEnv(name, value) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
