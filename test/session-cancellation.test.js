import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { cancelSessionRequest, sendSessionRequest, shutdownSession } from "../src/session-client.js";
import { serveSession } from "../src/session-server.js";
import { fetchProgressContaining, fixtureCommands, providerRequest, request } from "./support/session.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

test("session cancellation closes the gateway, discards output, and permits the next request", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-cancel-test-"));
  const sessionFile = join(tempDir, "session.json");
  let markStarted;
  let release;
  let lateToolResult;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const serverDone = serveSession({
    sessionFile,
    handle: async (payload, runtime) => {
      if (payload.prompt === "after cancel") {
        return { type: "action_plan", request_id: payload.request_id, message: "next turn worked", actions: [] };
      }
      runtime.cancellation.onCancel(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        release();
      });
      markStarted();
      await gate;
      lateToolResult = await runtime.toolGateway.execute({ type: "show_osd", message: "too late" });
      return {
        type: "action_plan",
        request_id: payload.request_id,
        message: "must be discarded",
        actions: [{ type: "show_osd", message: "must not execute" }],
      };
    },
  });
  let stopped = false;

  try {
    const pending = sendSessionRequest({
      sessionFile,
      requestBody: request("cancel-one", "cancel me"),
      timeoutMs: 10000,
    });
    await started;
    const [firstCancel, repeatedCancel] = await Promise.all([
      cancelSessionRequest({ sessionFile, requestId: "cancel-one", timeoutMs: 5000 }),
      cancelSessionRequest({ sessionFile, requestId: "cancel-one", timeoutMs: 5000 }),
    ]);
    assert.equal(firstCancel.cancelled, true);
    assert.equal(repeatedCancel.cancelled, true);
    const response = await pending;
    assert.equal(response.cancelled, true);
    assert.equal(response.cancel_reason, "user");
    assert.deepEqual(response.actions, []);
    assert.match(lateToolResult.error, /cancelled/);

    const next = await sendSessionRequest({
      sessionFile,
      requestBody: request("cancel-two", "after cancel"),
      timeoutMs: 5000,
    });
    assert.equal(next.message, "next turn worked");
    assert.deepEqual(await cancelSessionRequest({
      sessionFile, requestId: "cancel-one", timeoutMs: 5000,
    }), { ok: true, active: false, request_id: "cancel-one" });
    await shutdownSession({ sessionFile, timeoutMs: 5000 });
    await serverDone;
    stopped = true;
  } finally {
    if (!stopped) {
      await shutdownSession({ sessionFile, timeoutMs: 1000 }).catch(() => {});
      await serverDone;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("session timeout uses cancellation and returns a terminal timeout plan", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-timeout-test-"));
  const sessionFile = join(tempDir, "session.json");
  let release;
  let seenReason;
  const gate = new Promise((resolve) => { release = resolve; });
  const serverDone = serveSession({
    sessionFile,
    handle: async (payload, runtime) => {
      runtime.cancellation.onCancel((reason) => {
        seenReason = reason;
        release();
      });
      await gate;
      return { type: "action_plan", request_id: payload.request_id, message: "late", actions: [] };
    },
  });
  let stopped = false;

  try {
    const timedRequest = request("timeout-one", "wait forever");
    timedRequest.options.timeout_sec = 1;
    const response = await sendSessionRequest({
      sessionFile,
      requestBody: timedRequest,
      timeoutMs: 6000,
    });
    assert.equal(seenReason, "timeout");
    assert.equal(response.cancelled, true);
    assert.equal(response.cancel_reason, "timeout");
    assert.equal(response.error, true);
    assert.deepEqual(response.actions, []);
    await shutdownSession({ sessionFile, timeoutMs: 5000 });
    await serverDone;
    stopped = true;
  } finally {
    if (!stopped) {
      await shutdownSession({ sessionFile, timeoutMs: 1000 }).catch(() => {});
      await serverDone;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});

for (const adapter of ["codex-cli", "claude-code", "opencode"]) {
  test(`${adapter} cancellation settles before the next provider turn`, async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-provider-cancel-test-"));
    const sessionFile = join(tempDir, "session.json");
    const fixture = join(__dirname, "fixtures", "provider-agent.js");
    const serverDone = serveSession({ sessionFile, providerCommands: fixtureCommands(fixture) });
    try {
      const pending = sendSessionRequest({
        sessionFile,
        requestBody: providerRequest(adapter, `cancel-${adapter}`, "slow cancel"),
        timeoutMs: 15000,
      });
      await fetchProgressContaining(
        sessionFile,
        `cancel-${adapter}`,
        `${adapter === "codex-cli" ? "Codex" : adapter === "claude-code" ? "Claude" : "OpenCode"} started working`,
        10000,
      );
      const cancelled = await cancelSessionRequest({
        sessionFile, requestId: `cancel-${adapter}`, timeoutMs: 5000,
      });
      assert.equal(cancelled.cancelled, true);
      assert.equal(cancelled.conversation_restarted, adapter === "claude-code");
      const response = await pending;
      assert.equal(response.cancelled, true);
      // Codex may either preserve the thread after a prompt interrupt or safely
      // replace it if the fixture misses the cancellation grace period.
      if (adapter === "codex-cli") assert.equal(typeof response.conversation_restarted, "boolean");
      else assert.equal(response.conversation_restarted, adapter === "claude-code");

      const next = await sendSessionRequest({
        sessionFile,
        requestBody: providerRequest(adapter, `after-${adapter}`, "session continuity after cancel"),
        timeoutMs: 15000,
      });
      assert.equal(next.message, "Provider session continued.");
      await shutdownSession({ sessionFile, timeoutMs: 5000 });
      await serverDone;
    } finally {
      await shutdownSession({ sessionFile, timeoutMs: 1000 }).catch(() => {});
      await serverDone;
      await rm(tempDir, { recursive: true, force: true });
    }
  });
}
