import { spawn } from "node:child_process";
import {
  MAX_APPROVAL_DETAILS_CHARS,
  MAX_APPROVAL_SUMMARY_CHARS,
} from "../protocol-limits.js";
import { PROJECT_NAME, PROJECT_VERSION } from "../project.js";
import {
  bindChildFailure,
  bindLineStream,
  bindStderr,
  bounded,
  childOptions,
  deferred,
  failure,
  itemText,
  messageFromText,
  stopChild,
  tomlString,
  unrestricted,
  withTimeout,
} from "../provider-runtime-utils.js";

export class CodexAppServerRuntime {
  constructor(common) {
    Object.assign(this, common);
    this.nextId = 1;
    this.pending = new Map();
    this.threadId = undefined;
    this.activeTurn = undefined;
    this.stderr = "";
    this.alive = false;
  }

  async start() {
    const timeoutSec = Math.max(1, Math.ceil(this.workspace.timeoutMs / 1000));
    const args = [
      ...this.baseArgs,
      "app-server",
      "--stdio",
      "--config", "mcp_servers={}",
      "--config", "apps={}",
      "--config", `mcp_servers.mpv_agent.command=${tomlString(process.execPath)}`,
      "--config", `mcp_servers.mpv_agent.args=[${tomlString(this.workspace.mcpScript)}]`,
      "--config", "mcp_servers.mpv_agent.startup_timeout_sec=10",
      "--config", `mcp_servers.mpv_agent.tool_timeout_sec=${timeoutSec}`,
      "--config", "mcp_servers.mpv_agent.default_tools_approval_mode=\"approve\"",
      "--config",
      `mcp_servers.mpv_agent.env={MPV_AGENT_TOOL_DIR=${tomlString(this.workspace.dir)},MPV_AGENT_TOOL_TIMEOUT_MS=${tomlString(String(this.workspace.timeoutMs))}}`,
    ];
    this.child = spawn(this.executable, args, childOptions(this.workspace));
    this.alive = true;
    bindLineStream(this.child.stdout, (line) => this.onLine(line));
    bindStderr(this.child.stderr, (value) => {
      this.stderr = bounded(`${this.stderr}${value}`);
    });
    bindChildFailure(this, "Codex app-server");
    await this.rpc("initialize", {
      clientInfo: { name: PROJECT_NAME, title: PROJECT_NAME, version: PROJECT_VERSION },
    });
    this.notify("initialized", {});
  }

  async warm(mode) {
    if (mode === "thread") await this.ensureThread();
  }

  async ensureThread() {
    if (this.threadId) return this.threadId;
    if (this.threadPromise) return this.threadPromise;
    const params = {
      cwd: this.workspace.cwd,
      approvalPolicy: unrestricted(this.options) ? "never" : "on-request",
      sandbox: unrestricted(this.options) ? "danger-full-access" : "workspace-write",
      serviceName: "mpv-agent",
    };
    this.threadPromise = this.rpc("thread/start", params).then((response) => {
      this.threadId = response?.thread?.id;
      if (!this.threadId) throw new Error("Codex app-server did not return a thread id.");
      return this.threadId;
    });
    try { return await this.threadPromise; }
    finally { this.threadPromise = undefined; }
  }

  async runTurn({ prompt, timeoutMs, progress, approval }) {
    const turn = deferred();
    const active = {
      ...turn,
      id: undefined,
      message: undefined,
      progress,
      cancelRequested: false,
      interruptPromise: undefined,
      approval,
    };
    this.activeTurn = active;
    try {
      const threadId = await this.ensureThread();
      const params = {
        threadId,
        input: [{ type: "text", text: prompt }],
        cwd: this.workspace.cwd,
        approvalPolicy: unrestricted(this.options) ? "never" : "on-request",
        sandboxPolicy: unrestricted(this.options)
          ? { type: "dangerFullAccess" }
          : { type: "workspaceWrite", writableRoots: [this.workspace.cwd], networkAccess: false },
        outputSchema: this.finalOutputSchema,
      };
      const started = await this.rpc("turn/start", params);
      active.id = started?.turn?.id;
      if (active.cancelRequested) await this.interrupt(active);
      const result = await withTimeout(turn.promise, timeoutMs, "Codex app-server turn timed out.");
      const message = messageFromText(result.message);
      if (message === undefined) {
        return failure("codex-cli returned malformed structured final output.", this.stderr || result.diagnostic);
      }
      return { ok: true, message, sessionId: threadId };
    } catch (error) {
      return failure(`Codex failed: ${error.message}`, this.stderr);
    } finally {
      if (this.activeTurn === active) this.activeTurn = undefined;
    }
  }

  async cancel() {
    const active = this.activeTurn;
    if (!active) return { conversationRestarted: false };
    active.cancelRequested = true;
    if (active.id) await this.interrupt(active);
    return { conversationRestarted: false };
  }

  interrupt(active) {
    if (active.interruptPromise) return active.interruptPromise;
    active.interruptPromise = this.rpc("turn/interrupt", {
      threadId: this.threadId,
      turnId: active.id,
    });
    return active.interruptPromise;
  }

  rpc(method, params) {
    if (!this.alive) return Promise.reject(new Error("Codex app-server is not running."));
    const id = this.nextId++;
    const pending = deferred();
    this.pending.set(id, pending);
    this.child.stdin.write(`${JSON.stringify({ method, id, params })}\n`);
    return pending.promise;
  }

  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ method, params })}\n`);
  }

  onLine(line) {
    let event;
    try { event = JSON.parse(line); }
    catch { return; }
    if (event.id !== undefined && !event.method) {
      const pending = this.pending.get(event.id);
      if (!pending) return;
      this.pending.delete(event.id);
      if (event.error) pending.reject(new Error(event.error.message ?? "Codex app-server request failed."));
      else pending.resolve(event.result);
      return;
    }
    if (event.id !== undefined && event.method) {
      void this.answerServerRequest(event);
      return;
    }
    const active = this.activeTurn;
    if (!active || !event.method) return;
    const params = event.params ?? {};
    if (event.method === "turn/started") {
      active.progress?.("Codex started working");
    } else if (event.method === "item/started") {
      const type = params.item?.type;
      if (type === "mcpToolCall") active.progress?.("Codex is calling the mpv tool");
      else if (type === "commandExecution") active.progress?.(codexCommandProgress(params.item?.command));
    } else if (event.method === "item/completed" && params.item?.type === "agentMessage") {
      active.message = itemText(params.item);
      const status = messageFromText(active.message) ?? active.message;
      if (typeof status === "string") active.progress?.(status);
    } else if (event.method === "turn/completed") {
      const error = params.turn?.error;
      if (error) active.reject(new Error(error.message ?? "Codex turn failed."));
      else active.resolve({ message: active.message, diagnostic: JSON.stringify(params.turn ?? {}) });
      active.progress?.("Codex finished working");
    } else if (event.method === "error") {
      active.progress?.(params.message ?? "Codex reported an error");
    }
  }

  async answerServerRequest(event) {
    let result = {};
    if (/requestApproval$/.test(event.method)) {
      const decision = await this.activeTurn?.approval?.(codexApproval(event))
        ?? { approved: false, reason: "No interactive approval channel." };
      if (event.method === "item/permissions/requestApproval") {
        result = decision.approved
          ? { permissions: event.params?.permissions ?? {}, scope: "turn" }
          : { permissions: {}, scope: "turn" };
      } else {
        result = { decision: decision.approved ? "accept" : "decline" };
      }
    } else if (event.method === "tool/requestUserInput") {
      result = { answers: {} };
    }
    if (this.alive) this.child.stdin.write(`${JSON.stringify({ id: event.id, result })}\n`);
  }

  async stop() {
    await stopChild(this.child);
    this.alive = false;
  }
}

function codexApproval(event) {
  const params = event.params ?? {};
  const command = Array.isArray(params.command) ? params.command.join(" ") : params.command;
  if (event.method === "item/commandExecution/requestApproval") {
    return {
      provider: "codex",
      kind: "command",
      title: "Codex wants to run a command",
      summary: bounded(params.reason || command || "Run a local command once.", MAX_APPROVAL_SUMMARY_CHARS),
      details: bounded(JSON.stringify({ command, cwd: params.cwd }), MAX_APPROVAL_DETAILS_CHARS),
    };
  }
  if (event.method === "item/fileChange/requestApproval") {
    return {
      provider: "codex",
      kind: "file",
      title: "Codex wants to change files",
      summary: bounded(params.reason || "Apply a local file change once.", MAX_APPROVAL_SUMMARY_CHARS),
      details: bounded(JSON.stringify({ grantRoot: params.grantRoot }), MAX_APPROVAL_DETAILS_CHARS),
    };
  }
  return {
    provider: "codex",
    kind: "permission",
    title: "Codex requests additional access",
    summary: bounded(params.reason || "Grant the requested permissions for this turn.", MAX_APPROVAL_SUMMARY_CHARS),
    details: bounded(JSON.stringify(params.permissions ?? params), MAX_APPROVAL_DETAILS_CHARS),
  };
}

function codexCommandProgress(command) {
  const text = Array.isArray(command) ? command.join(" ") : command;
  return text ? `Codex is running: ${bounded(text, 200)}` : "Codex is running a local command";
}
