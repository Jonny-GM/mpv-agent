import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestTimeoutMs } from "./config.js";
import { handleRequest, handleWarmup } from "./helper.js";
import { stopProviderRuntimes } from "./builtin-session-agent.js";
import {
  boundedText,
  MAX_APPROVAL_DETAILS_CHARS,
  MAX_APPROVAL_SUMMARY_CHARS,
  MAX_STATUS_CHARS,
  MAX_TOOL_RESULT_BYTES,
  positiveInteger,
} from "./protocol-limits.js";

export async function serveSession({
  sessionFile,
  parentPid,
  handle = handleRequest,
  warm = handleWarmup,
  providerCommands,
}) {
  if (!sessionFile) {
    throw new Error("--session-file is required for --serve");
  }

  const token = randomBytes(24).toString("hex");
  const sessionId = randomUUID();
  const providerSessions = new Map();
  const providerWorkspaceRoot = await mkdtemp(join(tmpdir(), `mpv-agent-session-${process.pid}-`));
  const toolGateways = new Map();
  const activeRequests = new Map();
  let parentWatch;
  let runtimesStopped = false;

  const runtimeContext = (toolGateway, cancellation) => ({
    toolGateway,
    cancellation,
    providerSessions,
    providerWorkspaceRoot,
    sessionId,
    providerCommands,
  });

  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      writeJson(response, 401, { error: "unauthorized" });
      return;
    }

    if (request.method === "POST" && request.url === "/request") {
      let payload;
      try {
        payload = JSON.parse(await readAll(request));
        const toolGateway = createToolGateway(payload.request_id);
        const cancellation = createRequestCancellation(
          payload.request_id,
          toolGateway,
          requestTimeoutMs(payload.options),
        );
        toolGateways.set(payload.request_id, toolGateway);
        activeRequests.set(payload.request_id, cancellation);
        let actionPlan;
        try {
          actionPlan = await handle(
            withSessionContext(payload, sessionId),
            runtimeContext(toolGateway, cancellation),
          );
          if (cancellation.cancelled) {
            actionPlan = cancelledActionPlan(payload.request_id, cancellation);
          }
        } finally {
          cancellation.finish();
          toolGateway.close();
          toolGateways.delete(payload.request_id);
          activeRequests.delete(payload.request_id);
        }
        writeJson(response, 200, actionPlan);
      } catch (error) {
        writeJson(response, 400, {
          type: "action_plan",
          request_id: typeof payload?.request_id === "string" ? payload.request_id : "unknown",
          message: `Session helper failed: ${error.message}`,
          actions: [],
          error: true,
        });
      }
      return;
    }

    if (request.method === "POST" && request.url === "/request/cancel") {
      try {
        const payload = JSON.parse(await readAll(request));
        const cancellation = activeRequests.get(payload.request_id);
        if (!cancellation) {
          writeJson(response, 200, { ok: true, active: false, request_id: payload.request_id });
          return;
        }
        await cancellation.cancel("user");
        writeJson(response, 200, {
          ok: true,
          active: true,
          cancelled: true,
          request_id: payload.request_id,
          conversation_restarted: cancellation.conversationRestarted,
        });
      } catch (error) {
        writeJson(response, 400, { error: error.message });
      }
      return;
    }

    if (request.method === "POST" && request.url === "/warmup") {
      try {
        const payload = JSON.parse(await readAll(request));
        const result = await warm(withSessionContext(payload, sessionId), runtimeContext());
        writeJson(response, result.ok ? 200 : 400, result.ok ? result : { error: result.message });
      } catch (error) {
        writeJson(response, 400, { error: error.message });
      }
      return;
    }

    if (request.method === "POST" && request.url === "/tool/next") {
      try {
        const payload = JSON.parse(await readAll(request));
        const gateway = toolGateways.get(payload.request_id);
        if (!gateway) {
          writeJson(response, 200, { type: "no_tool", request_id: payload.request_id });
          return;
        }
        writeJson(response, 200, await gateway.next(positiveInteger(payload.timeout_ms, 1000)));
      } catch (error) {
        writeJson(response, 400, { error: error.message });
      }
      return;
    }

    if (request.method === "POST" && request.url === "/tool/result") {
      try {
        const payload = JSON.parse(await readAll(request));
        const gateway = toolGateways.get(payload.request_id);
        if (!gateway) {
          writeJson(response, 404, { error: "request is not active" });
          return;
        }
        if (payload.approval_id) gateway.resolveApproval(payload);
        else gateway.resolve(payload);
        writeJson(response, 200, { ok: true });
      } catch (error) {
        writeJson(response, 400, { error: error.message });
      }
      return;
    }

    if ((request.method === "GET" || request.method === "POST") && request.url === "/health") {
      writeJson(response, 200, {
        ok: true,
        session_id: sessionId,
        provider_sessions: [...providerSessions.entries()]
          .filter(([, state]) => state.started)
          .map(([adapter]) => adapter),
      });
      return;
    }

    if (request.method === "POST" && request.url === "/shutdown") {
      writeJson(response, 200, { ok: true });
      await stopRuntimes();
      server.close();
      server.closeIdleConnections?.();
      await rm(sessionFile, { force: true });
      return;
    }

    writeJson(response, 404, { error: "not found" });
  });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    await rm(providerWorkspaceRoot, { recursive: true, force: true });
    throw error;
  }

  const address = server.address();
  const session = {
    pid: process.pid,
    session_id: sessionId,
    base_url: `http://127.0.0.1:${address.port}`,
    token,
    started_at: new Date().toISOString(),
  };
  await writeFile(sessionFile, `${JSON.stringify(session)}\n`);

  const watchedParentPid = positiveInteger(parentPid, 0);
  if (watchedParentPid > 0) {
    parentWatch = setInterval(() => {
      if (processExists(watchedParentPid)) {
        return;
      }
      server.close();
      server.closeIdleConnections?.();
    }, 1000);
    parentWatch.unref?.();
  }

  return new Promise((resolve) => {
    server.once("close", async () => {
      clearInterval(parentWatch);
      await stopRuntimes();
      await rm(sessionFile, { force: true });
      await rm(providerWorkspaceRoot, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
      resolve();
    });
  });

  async function stopRuntimes() {
    if (runtimesStopped) return;
    runtimesStopped = true;
    await stopProviderRuntimes({ providerSessions });
  }
}

function createToolGateway(requestId) {
  const queue = [];
  const waiters = [];
  const pending = new Map();
  const pendingApprovals = new Map();
  let closed = false;
  let closedReason = "request is no longer active";

  return {
    progress(message) {
      if (closed) {
        return;
      }
      enqueue({
        type: "agent_progress",
        request_id: requestId,
        message: boundedText(message, MAX_STATUS_CHARS),
      });
    },
    execute(toolRequest, timeoutMs = 30000) {
      if (closed) {
        return Promise.resolve({ ok: false, error: closedReason });
      }

      const id = randomUUID();
      const message = {
        type: "tool_call",
        request_id: requestId,
        id,
        tool_request: toolRequest,
      };

      const promise = new Promise((resolveTool) => {
        pending.set(id, resolveTool);
      });
      const timer = setTimeout(() => {
        const resolveTool = pending.get(id);
        if (!resolveTool) {
          return;
        }
        pending.delete(id);
        resolveTool({ ok: false, error: "mpv tool request timed out" });
      }, timeoutMs);

      enqueue(message);

      return promise.finally(() => clearTimeout(timer));
    },
    requestApproval(approval, timeoutMs = 30000) {
      if (closed) return Promise.resolve({ approved: false, reason: closedReason });
      const id = randomUUID();
      const message = {
        type: "approval_request",
        request_id: requestId,
        id,
        approval: normalizeApproval(approval),
      };
      const promise = new Promise((resolveApproval) => pendingApprovals.set(id, resolveApproval));
      const timer = setTimeout(() => {
        const resolveApproval = pendingApprovals.get(id);
        if (!resolveApproval) return;
        pendingApprovals.delete(id);
        resolveApproval({ approved: false, reason: "approval timed out" });
      }, timeoutMs);
      enqueue(message);
      return promise.finally(() => clearTimeout(timer));
    },
    next(timeoutMs) {
      if (queue.length > 0) {
        return Promise.resolve(queue.shift());
      }
      if (closed) {
        return Promise.resolve({ type: "no_tool", request_id: requestId });
      }
      return new Promise((resolveNext) => {
        const waiter = {
          resolve: resolveNext,
          timer: undefined,
        };
        const timer = setTimeout(() => {
          removeWaiter(waiter);
          resolveNext({ type: "no_tool", request_id: requestId });
        }, timeoutMs);
        waiter.timer = timer;
        waiters.push(waiter);
      });
    },
    resolve(result) {
      const id = result.tool_id ?? result.id;
      const resolveTool = pending.get(id);
      if (!resolveTool) {
        return;
      }
      pending.delete(id);
      if (toolResultSize(result.result) > MAX_TOOL_RESULT_BYTES) {
        resolveTool({ ok: false, error: "mpv tool result exceeds 16 KiB" });
        return;
      }
      resolveTool({
        ok: Boolean(result.ok),
        result: result.result,
        error: boundedText(result.error),
      });
    },
    resolveApproval(result) {
      const id = result.approval_id ?? result.id;
      const resolveApproval = pendingApprovals.get(id);
      if (!resolveApproval) return;
      pendingApprovals.delete(id);
      resolveApproval({
        approved: result.decision === "approve",
        reason: result.decision === "approve" ? "approved once" : "denied",
      });
    },
    cancel(reason = "request cancelled") {
      close(reason);
    },
    close() {
      close("request completed before tool result");
    },
  };

  function close(reason) {
    if (closed) return;
    closed = true;
    closedReason = reason;
    queue.length = 0;
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      clearTimeout(waiter.timer);
      waiter.resolve({ type: "no_tool", request_id: requestId });
    }
    for (const [id, resolveTool] of pending.entries()) {
      resolveTool({ ok: false, error: reason, id });
    }
    pending.clear();
    for (const resolveApproval of pendingApprovals.values()) {
      resolveApproval({ approved: false, reason });
    }
    pendingApprovals.clear();
  }

  function enqueue(message) {
    const waiter = waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }
    queue.push(message);
  }

  function removeWaiter(waiter) {
    const index = waiters.indexOf(waiter);
    if (index >= 0) {
      waiters.splice(index, 1);
    }
  }
}

function normalizeApproval(value = {}) {
  const kind = new Set(["command", "file", "network", "tool", "permission"]).has(value.kind)
    ? value.kind
    : "permission";
  return {
    provider: boundedText(value.provider, 40) || "provider-agent",
    kind,
    title: boundedText(value.title, 120) || "Permission required",
    summary: boundedText(value.summary, MAX_APPROVAL_SUMMARY_CHARS) || "The agent requested an additional capability.",
    details: boundedText(value.details, MAX_APPROVAL_DETAILS_CHARS) || "",
  };
}

function createRequestCancellation(requestId, toolGateway, timeoutMs) {
  const handlers = new Set();
  let cancelPromise;
  let timer;
  const state = {
    requestId,
    cancelled: false,
    reason: undefined,
    conversationRestarted: false,
    onCancel(handler) {
      if (typeof handler !== "function") return () => {};
      if (state.cancelled) {
        const prior = cancelPromise ?? Promise.resolve();
        const lateHandler = Promise.resolve().then(() => handler(state.reason));
        cancelPromise = Promise.allSettled([prior, lateHandler]).then(() => ({
          cancelled: true,
          reason: state.reason,
          conversation_restarted: state.conversationRestarted,
        }));
        return () => {};
      }
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    markConversationRestarted() {
      state.conversationRestarted = true;
    },
    wait() {
      return cancelPromise ?? Promise.resolve({ cancelled: false });
    },
    cancel(reason = "user") {
      if (cancelPromise) return cancelPromise;
      state.cancelled = true;
      state.reason = reason === "timeout" ? "timeout" : "user";
      clearTimeout(timer);
      toolGateway.cancel(state.reason === "timeout" ? "request timed out" : "request cancelled");
      cancelPromise = Promise.allSettled([...handlers].map((handler) => handler(state.reason)))
        .then(() => ({
          cancelled: true,
          reason: state.reason,
          conversation_restarted: state.conversationRestarted,
        }));
      return cancelPromise;
    },
    finish() {
      clearTimeout(timer);
      handlers.clear();
    },
  };
  timer = setTimeout(() => {
    state.cancel("timeout").catch(() => {});
  }, timeoutMs);
  timer.unref?.();
  return state;
}

function cancelledActionPlan(requestId, cancellation) {
  const timeout = cancellation.reason === "timeout";
  return {
    type: "action_plan",
    request_id: requestId,
    message: timeout ? "Agent request timed out." : "Request cancelled.",
    actions: [],
    cancelled: true,
    cancel_reason: timeout ? "timeout" : "user",
    conversation_restarted: cancellation.conversationRestarted,
    ...(timeout ? { error: true } : {}),
  };
}

function toolResultSize(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value ?? null));
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function withSessionContext(payload, sessionId) {
  return {
    ...payload,
    session_id: sessionId,
  };
}

function writeJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    "Connection": "close",
  });
  response.end(payload);
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    let data = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      data += chunk;
    });
    stream.on("error", reject);
    stream.on("end", () => resolve(data));
  });
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
