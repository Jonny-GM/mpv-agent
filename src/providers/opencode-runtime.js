import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  MAX_APPROVAL_DETAILS_CHARS,
  MAX_APPROVAL_SUMMARY_CHARS,
} from "../protocol-limits.js";
import {
  bindChildFailure,
  bindStderr,
  bounded,
  childOptions,
  deferred,
  failure,
  freePort,
  httpJson,
  messageFromObject,
  messageFromText,
  openEventStream,
  stopChild,
  waitForHttp,
  withTimeout,
} from "../provider-runtime-utils.js";

export class OpenCodeServerRuntime {
  constructor(common) {
    Object.assign(this, common);
    this.password = randomBytes(24).toString("hex");
    this.username = "mpv-agent";
    this.sessionId = undefined;
    this.stderr = "";
    this.alive = false;
    this.cancelRequested = false;
    this.turnRunning = false;
  }

  async start() {
    this.port = await freePort();
    this.baseUrl = `http://127.0.0.1:${this.port}`;
    const args = [...this.baseArgs, "serve", "--hostname", "127.0.0.1", "--port", String(this.port)];
    const env = {
      ...this.workspace.env,
      OPENCODE_SERVER_USERNAME: this.username,
      OPENCODE_SERVER_PASSWORD: this.password,
    };
    this.child = spawn(this.executable, args, { ...childOptions(this.workspace), env });
    this.alive = true;
    bindStderr(this.child.stderr, (value) => {
      this.stderr = bounded(`${this.stderr}${value}`);
    });
    bindChildFailure(this, "OpenCode server");
    await waitForHttp(this, "/global/health", 10000);
  }

  async warm(mode) {
    if (mode === "thread") await this.ensureThread();
  }

  async ensureThread() {
    if (this.sessionId) return this.sessionId;
    if (this.threadPromise) return this.threadPromise;
    this.threadPromise = this.http("POST", "/session", { title: "mpv-agent session" }).then((session) => {
      this.sessionId = session?.id;
      if (!this.sessionId) throw new Error("OpenCode server did not return a session id.");
      return this.sessionId;
    });
    try { return await this.threadPromise; }
    finally { this.threadPromise = undefined; }
  }

  async runTurn({ prompt, timeoutMs, progress, approval }) {
    const sessionId = await this.ensureThread();
    if (this.cancelRequested) {
      this.cancelRequested = false;
      return failure("OpenCode turn cancelled.");
    }
    progress?.("OpenCode started working");
    this.turnRunning = true;
    const turn = deferred();
    turn.promise.catch(() => {});
    this.activeTurn = {
      ...turn,
      idle: deferred(),
      sessionId,
      progress,
      approval,
      message: undefined,
      error: undefined,
      cancelRequested: false,
    };
    const events = openEventStream(this.baseUrl, this.username, this.password, (event) => {
      void this.onEvent(event);
    }, (error) => this.activeTurn?.reject(error));
    try {
      await events.ready;
      await this.http("POST", `/session/${encodeURIComponent(sessionId)}/prompt_async`, {
        parts: [{ type: "text", text: prompt }],
      });
      const result = await withTimeout(turn.promise, timeoutMs, "OpenCode turn timed out.");
      if (result.error) return failure(`OpenCode failed: ${result.error}`, this.stderr);
      const message = messageFromText(result.message) ?? messageFromObject(result.message);
      if (message === undefined) {
        return failure("opencode returned malformed structured final output.", String(result.message ?? ""));
      }
      progress?.("OpenCode finished working");
      return { ok: true, message, sessionId };
    } catch (error) {
      return failure(`OpenCode failed: ${error.message}`, this.stderr);
    } finally {
      events.close();
      this.turnRunning = false;
      this.cancelRequested = false;
      this.activeTurn = undefined;
    }
  }

  async onEvent(event) {
    const active = this.activeTurn;
    const props = event?.properties ?? {};
    if (!active || (props.sessionID && props.sessionID !== active.sessionId)) return;
    if (event.type === "message.part.updated") {
      const part = props.part;
      if (part?.sessionID !== active.sessionId) return;
      if (part.type === "text" && typeof part.text === "string") {
        active.message = part.text;
        active.progress?.(messageFromText(part.text) ?? part.text);
      } else if (part.type === "tool" && part.state?.status === "running") {
        active.progress?.(`OpenCode is using ${part.tool ?? "a tool"}`);
      }
    } else if (event.type === "permission.asked") {
      const result = await active.approval?.(openCodeApproval(props))
        ?? { approved: false, reason: "No interactive approval channel." };
      await this.replyPermission(active.sessionId, props.id ?? props.requestID, result.approved);
    } else if (event.type === "session.error") {
      active.error = props.error?.data?.message ?? props.error?.name ?? "provider session error";
    } else if (event.type === "session.status" && props.status?.type === "idle") {
      active.idle.resolve();
      if (active.cancelRequested) active.reject(new Error("OpenCode turn cancelled."));
      else active.resolve({ message: active.message, error: active.error });
    }
  }

  async replyPermission(sessionId, permissionId, approved) {
    if (!permissionId) return;
    try {
      await this.http("POST", `/permission/${encodeURIComponent(permissionId)}/reply`, {
        reply: approved ? "once" : "reject",
      });
    } catch {
      await this.http("POST", `/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`, {
        response: approved ? "once" : "reject",
        remember: false,
      });
    }
  }

  async cancel() {
    const turnStarted = this.turnRunning;
    this.cancelRequested = true;
    const active = this.activeTurn;
    if (active) active.cancelRequested = true;
    if (this.sessionId && this.turnRunning) {
      await this.http("POST", `/session/${encodeURIComponent(this.sessionId)}/abort`, {});
    }
    if (active) {
      await withTimeout(active.idle.promise, 1000, "OpenCode abort did not settle.").catch(() => {});
      active.reject(new Error("OpenCode turn cancelled."));
    }
    return { conversationRestarted: false, turnStarted };
  }

  http(method, path, body) {
    return httpJson(this.baseUrl, method, path, body, this.username, this.password);
  }

  async stop() {
    await this.http("POST", "/instance/dispose", {}).catch(() => {});
    await stopChild(this.child);
    this.alive = false;
  }
}

function openCodeApproval(permission) {
  const name = String(permission.permission ?? "permission");
  const patterns = Array.isArray(permission.patterns) ? permission.patterns : [];
  const metadata = permission.metadata ?? {};
  const kind = name === "bash" ? "command"
    : name === "edit" || name === "external_directory" ? "file"
      : name === "webfetch" || name === "websearch" ? "network" : "tool";
  return {
    provider: "opencode",
    kind,
    title: `OpenCode requests ${name}`,
    summary: bounded(patterns.join(", ") || `Allow ${name} once.`, MAX_APPROVAL_SUMMARY_CHARS),
    details: bounded(JSON.stringify(metadata), MAX_APPROVAL_DETAILS_CHARS),
  };
}
