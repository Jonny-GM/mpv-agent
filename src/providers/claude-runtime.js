import { spawn } from "node:child_process";
import {
  bindChildFailure,
  bindLineStream,
  bindStderr,
  bounded,
  childOptions,
  claudeEventText,
  deferred,
  failure,
  messageFromObject,
  messageFromText,
  parseJson,
  stopChild,
  unrestricted,
  waitForSpawn,
  withTimeout,
} from "../provider-runtime-utils.js";

export class ClaudeStreamRuntime {
  constructor(common) {
    Object.assign(this, common);
    this.sessionId = this.workspace.seedId;
    this.activeTurn = undefined;
    this.stderr = "";
    this.alive = false;
  }

  async start() {
    const args = [
      ...this.baseArgs,
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--replay-user-messages",
      "--exclude-dynamic-system-prompt-sections",
      "--json-schema", JSON.stringify(this.finalOutputSchema),
      "--session-id", this.sessionId,
    ];
    if (unrestricted(this.options)) {
      args.push("--dangerously-skip-permissions", "--permission-mode", "bypassPermissions");
    } else {
      args.push(
        "--permission-mode", "default",
        "--mcp-config", this.workspace.claudeMcpConfigPath,
        "--permission-prompt-tool", "mcp__mpv_agent_approval__approval_prompt",
        "--no-chrome",
        "--disable-slash-commands",
        ...this.workspace.readDirs.map((dir) => `--add-dir=${dir}`),
        `--allowedTools=${["Bash(mpv-agent-tool *)", "Read", "Glob", "Grep"].join(",")}`,
      );
    }
    this.child = spawn(this.executable, args, childOptions(this.workspace));
    this.alive = true;
    bindLineStream(this.child.stdout, (line) => this.onLine(line));
    bindStderr(this.child.stderr, (value) => {
      this.stderr = bounded(`${this.stderr}${value}`);
    });
    bindChildFailure(this, "Claude Code stream");
    await waitForSpawn(this.child, "Claude Code stream");
  }

  async warm() {
    // Starting the JSONL process performs all provider-supported non-inference setup.
  }

  async runTurn({ prompt, timeoutMs, progress }) {
    if (!this.alive) return failure("Claude Code stream is not running.", this.stderr);
    const turn = deferred();
    this.activeTurn = { ...turn, progress };
    const input = {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: prompt }] },
    };
    this.child.stdin.write(`${JSON.stringify(input)}\n`);
    progress?.("Claude started working");
    try {
      const event = await withTimeout(turn.promise, timeoutMs, "Claude Code turn timed out.");
      const raw = event.structured_output ?? parseJson(event.result) ?? event;
      const message = messageFromObject(raw);
      if (message === undefined) {
        return failure("claude-code returned malformed structured final output.", this.stderr || JSON.stringify(event));
      }
      return { ok: true, message, sessionId: event.session_id ?? this.sessionId };
    } catch (error) {
      return failure(`Claude Code failed: ${error.message}`, this.stderr);
    } finally {
      this.activeTurn = undefined;
    }
  }

  async cancel() {
    this.activeTurn?.reject?.(new Error("Claude Code turn cancelled."));
    await stopChild(this.child);
    this.alive = false;
    return { conversationRestarted: true };
  }

  onLine(line) {
    const event = parseJson(line);
    const active = this.activeTurn;
    if (!active || !event) return;
    if (event.type === "assistant") {
      const text = claudeEventText(event);
      if (text) active.progress?.(messageFromText(text) ?? text);
    } else if (event.type === "result") {
      if (event.is_error) active.reject(new Error(event.result ?? "Claude Code turn failed."));
      else active.resolve(event);
      active.progress?.("Claude finished working");
    }
  }

  async stop() {
    await stopChild(this.child);
    this.alive = false;
  }
}
