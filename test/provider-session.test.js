import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { healthSession, sendSessionRequest, shutdownSession, warmSession } from "../src/session-client.js";
import { serveSession } from "../src/session-server.js";
import { BACKEND_BY_ADAPTER, fixtureCommands, providerRequest, request } from "./support/session.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

for (const adapter of ["codex-cli", "claude-code", "opencode"]) {
  test(`${adapter} supports provider-agnostic thread warmup without a model turn`, async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-warmup-test-"));
    const sessionFile = join(tempDir, "session.json");
    const fixture = join(__dirname, "fixtures", "provider-agent.js");
    const serverDone = serveSession({ sessionFile, providerCommands: fixtureCommands(fixture) });
    let stopped = false;
    try {
      const result = await warmSession({
        sessionFile,
        requestBody: {
          type: "warmup_request",
          request_id: `warm-${adapter}`,
          context: {},
          options: { backend: BACKEND_BY_ADAPTER[adapter], timeout_sec: 5 },
        },
        timeoutMs: 5000,
      });
      assert.equal(result.ok, true);
      assert.equal(result.mode, "thread");
      assert.equal(result.thread_ready, true);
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

for (const adapter of ["codex-cli", "claude-code", "opencode"]) {
  test(`${adapter} maps unrestricted agent access to the provider bypass`, async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-options-test-"));
    const sessionFile = join(tempDir, "session.json");
    const fixture = join(__dirname, "fixtures", "provider-agent.js");
    const serverDone = serveSession({ sessionFile, providerCommands: fixtureCommands(fixture) });
    let stopped = false;
    try {
      const response = await sendSessionRequest({
        sessionFile,
        requestBody: providerRequest(adapter, `options-${adapter}`, "session continuity options", false, {
          agent_access: "unrestricted",
          mpv_access: "guarded",
        }),
        timeoutMs: 5000,
      });
      assert.equal(response.message, "Provider session continued.");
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

test("session server supplies one stable logical session and shuts down", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-session-test-"));
  const sessionFile = join(tempDir, "session.json");
  const seenSessionIds = [];
  const seenSessionMaps = [];
  const seenWorkspaceRoots = [];

  const serverDone = serveSession({
    sessionFile,
    handle: async (payload, runtime) => {
      seenSessionIds.push(payload.session_id);
      seenSessionMaps.push(runtime.providerSessions);
      seenWorkspaceRoots.push(runtime.providerWorkspaceRoot);
      return {
        type: "action_plan",
        request_id: payload.request_id,
        message: `session=${payload.session_id}`,
        actions: [],
      };
    },
  });

  try {
    const first = await sendSessionRequest({
      sessionFile,
      requestBody: request("one", "pause"),
      timeoutMs: 5000,
    });
    const second = await sendSessionRequest({
      sessionFile,
      requestBody: request("two", "resume"),
      timeoutMs: 5000,
    });

    assert.equal(seenSessionIds.length, 2);
    assert.equal(seenSessionIds[0], seenSessionIds[1]);
    assert.equal(first.message, `session=${seenSessionIds[0]}`);
    assert.equal(second.message, `session=${seenSessionIds[0]}`);
    assert.equal(seenSessionMaps[0], seenSessionMaps[1]);
    assert.equal(seenWorkspaceRoots[0], seenWorkspaceRoots[1]);
    assert.deepEqual(await healthSession({ sessionFile, timeoutMs: 5000 }), {
      ok: true,
      session_id: seenSessionIds[0],
      provider_sessions: [],
    });

    const shutdown = await shutdownSession({ sessionFile, timeoutMs: 5000 });
    assert.deepEqual(shutdown, { ok: true });
    await serverDone;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

for (const adapter of ["codex-cli", "claude-code", "opencode"]) {
  test(`${adapter} resumes its provider conversation in one mpv session`, async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-session-test-"));
    const sessionFile = join(tempDir, "session.json");
    const fixture = join(__dirname, "fixtures", "provider-agent.js");
    const serverDone = serveSession({ sessionFile, providerCommands: fixtureCommands(fixture) });
    let stopped = false;
    const requestForProvider = (id, prompt, pause) => ({
      type: "user_request",
      request_id: id,
      prompt,
      context: {
        pause,
        properties: { pause },
      },
      options: { backend: BACKEND_BY_ADAPTER[adapter], timeout_sec: 5, max_actions: 5 },
      allowed_actions: ["show_osd", "set_property", "command"],
    });

    try {
      const first = await sendSessionRequest({
        sessionFile,
        requestBody: requestForProvider("first", "session continuity first", false),
        timeoutMs: 5000,
      });
      const second = await sendSessionRequest({
        sessionFile,
        requestBody: requestForProvider("second", "session continuity second", true),
        timeoutMs: 5000,
      });

      assert.equal(first.message, "Provider session continued.");
      assert.equal(second.message, "Provider session continued.");
      assert.deepEqual(first.actions, []);
      assert.deepEqual(second.actions, []);
      const health = await healthSession({ sessionFile, timeoutMs: 5000 });
      assert.deepEqual(health.provider_sessions, [adapter]);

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

test("switching built-in provider backends preserves each adapter conversation", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-session-test-"));
  const sessionFile = join(tempDir, "session.json");
  const fixture = join(__dirname, "fixtures", "provider-agent.js");
  const serverDone = serveSession({ sessionFile, providerCommands: fixtureCommands(fixture) });
  let stopped = false;

  try {
    for (const [adapter, id] of [
      ["codex-cli", "codex-first"],
      ["claude-code", "claude-first"],
      ["codex-cli", "codex-resumed"],
    ]) {
      const response = await sendSessionRequest({
        sessionFile,
        requestBody: providerRequest(adapter, id, `session continuity ${id}`),
        timeoutMs: 5000,
      });
      assert.equal(response.message, "Provider session continued.");
    }

    const health = await healthSession({ sessionFile, timeoutMs: 5000 });
    assert.deepEqual(health.provider_sessions, ["codex-cli", "claude-code"]);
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
