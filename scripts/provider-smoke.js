import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cancelSessionRequest,
  fetchToolRequest,
  sendSessionRequest,
  sendToolResult,
  shutdownSession,
  warmSession,
} from "../src/session-client.js";
import { serveSession } from "../src/session-server.js";

const backend = process.argv[2];
if (!new Set(["codex", "claude", "opencode"]).has(backend)) {
  throw new Error("usage: node scripts/provider-smoke.js <codex|claude|opencode>");
}

const tempDir = await mkdtemp(join(tmpdir(), `mpv-agent-${backend}-provider-smoke-`));
const sessionFile = join(tempDir, "session.json");
const serverDone = serveSession({ sessionFile });
let stopped = false;

try {
  status("warming provider runtime");
  await warmSession({
    sessionFile,
    requestBody: {
      type: "warmup_request",
      request_id: `warm-${backend}`,
      context: context(),
      options: options(),
    },
    timeoutMs: 30000,
  });
  status("provider warmup completed");

  const cancelId = `cancel-${backend}`;
  status("starting cancellable turn");
  const pendingCancel = sendSessionRequest({
    sessionFile,
    requestBody: request(cancelId,
      "Begin analyzing the current playback context in detail. This turn will be cancelled by the host."),
    timeoutMs: 100000,
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const cancellation = await cancelSessionRequest({ sessionFile, requestId: cancelId, timeoutMs: 10000 });
  status("cancellation acknowledged");
  assert.equal(cancellation.cancelled, true, "provider turn was not active for cancellation");
  const cancelled = await pendingCancel;
  status("cancelled turn settled");
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.cancel_reason, "user");

  const nextId = `next-${backend}`;
  let nextDone = false;
  status("starting post-cancellation turn");
  const pendingNext = sendSessionRequest({
    sessionFile,
    requestBody: request(nextId,
      "Confirm in one short status message that the agent is responsive after cancellation. Do not mutate mpv."),
    timeoutMs: 100000,
  }).finally(() => { nextDone = true; });
  const toolPump = serviceTools(nextId, () => nextDone);
  const next = await pendingNext;
  status("post-cancellation turn completed");
  await toolPump;
  assert.equal(next.error, undefined, next.message);
  assert.equal(next.cancelled, undefined);
  assert.equal(typeof next.message, "string");
  assert.ok(next.message.length > 0, "provider returned an empty status");

  status("shutting down provider runtime");
  await shutdownSession({ sessionFile, timeoutMs: 5000 });
  await serverDone;
  stopped = true;
  process.stdout.write(`${backend} live provider smoke passed: warmup, cancellation, and the next turn worked.\n`);
} finally {
  if (!stopped) {
    await shutdownSession({ sessionFile, timeoutMs: 1000 }).catch(() => {});
    await serverDone;
  }
  await rm(tempDir, { recursive: true, force: true });
}

function status(message) {
  process.stdout.write(`${backend} provider smoke: ${message}...\n`);
}

function context() {
  return {
    pause: false,
    properties: { pause: false },
    config_paths: [],
  };
}

function options() {
  return {
    backend,
    agent_access: "restricted",
    mpv_access: "guarded",
    timeout_sec: 90,
    max_actions: 5,
  };
}

function request(requestId, prompt) {
  return {
    type: "user_request",
    request_id: requestId,
    prompt,
    context: context(),
    options: options(),
    allowed_actions: ["show_osd", "set_property", "command"],
  };
}

async function serviceTools(requestId, done) {
  while (!done()) {
    const event = await fetchToolRequest({ sessionFile, requestId, timeoutMs: 500 });
    if (event.type !== "tool_call") continue;
    const tool = event.tool_request ?? {};
    const read = tool.type === "get_property";
    await sendToolResult({
      sessionFile,
      resultBody: {
        request_id: requestId,
        tool_id: event.id,
        ok: read,
        result: read ? { property: tool.property, value: tool.property === "pause" ? false : null } : undefined,
        error: read ? undefined : "live provider smoke is read-only",
      },
      timeoutMs: 5000,
    });
  }
}
