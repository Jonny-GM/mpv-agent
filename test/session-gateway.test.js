import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { fetchToolRequest, healthSession, sendSessionRequest, sendToolResult, shutdownSession } from "../src/session-client.js";
import { serveSession } from "../src/session-server.js";
import {
  fetchProgressContaining,
  fetchRequestType,
  fixtureCommands,
  providerRequest,
  request,
} from "./support/session.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

test("session server brokers live tool calls during an active request", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-session-test-"));
  const sessionFile = join(tempDir, "session.json");

  const serverDone = serveSession({
    sessionFile,
    handle: async (payload, runtime) => {
      const toolResult = await runtime.toolGateway.execute({
        type: "set_property",
        property: "pause",
        value: true,
      }, 5000);

      return {
        type: "action_plan",
        request_id: payload.request_id,
        message: toolResult.result?.executed ? "live tool worked" : "live tool failed",
        actions: [],
      };
    },
  });
  let stopped = false;

  try {
    const pendingRequest = sendSessionRequest({
      sessionFile,
      requestBody: request("live-one", "pause"),
      timeoutMs: 5000,
    });

    const toolCall = await fetchRequestType(sessionFile, "live-one", "tool_call");

    assert.equal(toolCall.type, "tool_call");
    assert.equal(toolCall.request_id, "live-one");
    assert.equal(toolCall.tool_request.type, "set_property");
    assert.equal(toolCall.tool_request.property, "pause");

    await sendToolResult({
      sessionFile,
      resultBody: {
        request_id: "live-one",
        tool_id: toolCall.id,
        ok: true,
        result: {
          executed: true,
        },
      },
      timeoutMs: 5000,
    });

    const response = await pendingRequest;
    assert.equal(response.message, "live tool worked");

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

test("session server forwards bounded agent progress during an active request", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-session-test-"));
  const sessionFile = join(tempDir, "session.json");
  let releaseRequest;
  let markStarted;
  const requestGate = new Promise((resolve) => {
    releaseRequest = resolve;
  });
  const requestStarted = new Promise((resolve) => {
    markStarted = resolve;
  });

  const serverDone = serveSession({
    sessionFile,
    handle: async (payload, runtime) => {
      runtime.toolGateway.progress("working ".repeat(100));
      markStarted();
      await requestGate;
      return { type: "action_plan", request_id: payload.request_id, message: "done", actions: [] };
    },
  });
  let stopped = false;

  try {
    const pendingRequest = sendSessionRequest({
      sessionFile,
      requestBody: request("progress-one", "status"),
      timeoutMs: 5000,
    });
    await requestStarted;
    const progress = await fetchToolRequest({ sessionFile, requestId: "progress-one", timeoutMs: 5000 });
    assert.equal(progress.type, "agent_progress");
    assert.equal(progress.request_id, "progress-one");
    assert.equal(progress.message.length, 240);
    releaseRequest();
    assert.equal((await pendingRequest).message, "done");

    await shutdownSession({ sessionFile, timeoutMs: 5000 });
    await serverDone;
    stopped = true;
  } finally {
    if (!stopped) {
      releaseRequest();
      await shutdownSession({ sessionFile, timeoutMs: 1000 }).catch(() => {});
      await serverDone;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("session server brokers a normalized approve-once decision", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-approval-test-"));
  const sessionFile = join(tempDir, "session.json");
  const serverDone = serveSession({
    sessionFile,
    handle: async (payload, runtime) => {
      const decision = await runtime.toolGateway.requestApproval({
        provider: "fixture",
        kind: "command",
        title: "Run subtitle downloader",
        summary: "uv run subliminal download",
        details: "x".repeat(3000),
      }, 5000);
      return {
        type: "action_plan",
        request_id: payload.request_id,
        message: decision.approved ? "approved" : "denied",
        actions: [],
      };
    },
  });
  let stopped = false;
  try {
    const pending = sendSessionRequest({
      sessionFile, requestBody: request("approval-one", "download subtitles"), timeoutMs: 5000,
    });
    const approval = await fetchRequestType(sessionFile, "approval-one", "approval_request");
    assert.equal(approval.type, "approval_request");
    assert.equal(approval.approval.kind, "command");
    assert.equal(approval.approval.details.length, 2000);
    await sendToolResult({
      sessionFile,
      resultBody: {
        request_id: "approval-one",
        approval_id: approval.id,
        decision: "approve",
      },
      timeoutMs: 5000,
    });
    assert.equal((await pending).message, "approved");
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
  test(`${adapter} maps a provider approval through the common request channel`, async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-provider-approval-test-"));
    const sessionFile = join(tempDir, "session.json");
    const fixture = join(__dirname, "fixtures", "provider-agent.js");
    const serverDone = serveSession({ sessionFile, providerCommands: fixtureCommands(fixture) });
    let stopped = false;
    try {
      const pending = sendSessionRequest({
        sessionFile,
        requestBody: providerRequest(adapter, `provider-approval-${adapter}`, "permission approval"),
        timeoutMs: 10000,
      });
      if (adapter === "codex-cli") {
        const progress = await fetchProgressContaining(
          sessionFile, `provider-approval-${adapter}`, "uv run subliminal", 10000,
        );
        assert.equal(progress.message, "Codex is running: uv run subliminal");
      }
      const approval = await fetchRequestType(
        sessionFile, `provider-approval-${adapter}`, "approval_request", 10000,
      );
      assert.equal(approval.type, "approval_request");
      assert.equal(approval.approval.provider, adapter === "claude-code" ? "claude" : adapter.replace("-cli", ""));
      await sendToolResult({
        sessionFile,
        resultBody: {
          request_id: `provider-approval-${adapter}`,
          approval_id: approval.id,
          decision: "approve",
        },
        timeoutMs: 5000,
      });
      assert.equal((await pending).message, "Provider operation approved.");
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
}

test("session server exits and removes its channel when its parent disappears", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-session-test-"));
  const sessionFile = join(tempDir, "session.json");
  const impossiblePid = 2147483647;
  const serverDone = serveSession({ sessionFile, parentPid: impossiblePid });

  try {
    await healthSession({ sessionFile, timeoutMs: 5000 });
    await Promise.race([
      serverDone,
      new Promise((_, reject) => setTimeout(() => reject(new Error("parent watchdog did not stop server")), 4000)),
    ]);
    await assert.rejects(() => readFile(sessionFile, "utf8"), /ENOENT/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("session server completes an active long poll when the request finishes", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-session-test-"));
  const sessionFile = join(tempDir, "session.json");
  let releaseRequest;
  let markStarted;
  const requestGate = new Promise((resolve) => {
    releaseRequest = resolve;
  });
  const requestStarted = new Promise((resolve) => {
    markStarted = resolve;
  });

  const serverDone = serveSession({
    sessionFile,
    handle: async (payload) => {
      markStarted();
      await requestGate;
      return {
        type: "action_plan",
        request_id: payload.request_id,
        message: "completed cleanly",
        actions: [],
      };
    },
  });
  let stopped = false;

  try {
    const pendingRequest = sendSessionRequest({
      sessionFile,
      requestBody: request("poll-close", "status"),
      timeoutMs: 5000,
    });
    await requestStarted;
    const pendingPoll = fetchToolRequest({
      sessionFile,
      requestId: "poll-close",
      timeoutMs: 5000,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseRequest();

    const [response, poll] = await Promise.all([pendingRequest, pendingPoll]);
    assert.equal(response.message, "completed cleanly");
    assert.deepEqual(poll, { type: "no_tool", request_id: "poll-close" });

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

test("session server rejects oversized live tool results", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-session-test-"));
  const sessionFile = join(tempDir, "session.json");

  const serverDone = serveSession({
    sessionFile,
    handle: async (payload, runtime) => {
      const toolResult = await runtime.toolGateway.execute({ type: "get_property", property: "track-list" }, 5000);
      return {
        type: "action_plan",
        request_id: payload.request_id,
        message: toolResult.error ?? "unexpected success",
        actions: [],
      };
    },
  });
  let stopped = false;

  try {
    const pendingRequest = sendSessionRequest({
      sessionFile,
      requestBody: request("large-result", "tracks"),
      timeoutMs: 5000,
    });
    const toolCall = await fetchRequestType(sessionFile, "large-result", "tool_call");
    await sendToolResult({
      sessionFile,
      resultBody: {
        request_id: "large-result",
        tool_id: toolCall.id,
        ok: true,
        result: { value: "x".repeat(20 * 1024) },
      },
      timeoutMs: 5000,
    });

    const response = await pendingRequest;
    assert.match(response.message, /exceeds 16 KiB/);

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
