import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);

if (args.includes("app-server")) {
  await runCodexAppServer();
} else if (flagValue("--input-format") === "stream-json") {
  await runClaudeStream();
} else if (args.includes("serve")) {
  await runOpenCodeServer();
} else {
  await runOneShot();
}

async function runCodexAppServer() {
  requireArgs(["app-server", "--stdio", "mcp_servers={}", "apps={}"]);
  validateCodexMcpConfig();
  const sessionId = randomUUID();
  writeMarker("codex-cli", { staticSeen: false });
  const activeTurns = new Map();
  const clientRequests = new Map();
  let nextClientRequestId = 10000;
  await readLines(process.stdin, async (message) => {
    if (message.id !== undefined && !message.method) {
      const pending = clientRequests.get(message.id);
      if (pending) {
        clientRequests.delete(message.id);
        pending(message.result);
      }
      return;
    }
    if (message.method === "initialize") {
      reply(message.id, { userAgent: "fixture" });
      return;
    }
    if (message.method === "initialized") return;
    if (message.method === "thread/start") {
      validateCodexPermissions(message.params);
      reply(message.id, { thread: { id: sessionId, sessionId } });
      notify("thread/started", { thread: { id: sessionId, sessionId } });
      return;
    }
    if (message.method === "turn/start") {
      const prompt = message.params?.input?.find((item) => item.type === "text")?.text ?? "";
      validatePrompt(prompt, "codex-cli");
      validateCodexPermissions(message.params);
      const turnId = randomUUID();
      reply(message.id, { turn: { id: turnId, status: "inProgress", items: [], error: null } });
      notify("turn/started", { turn: { id: turnId } });
      const state = { cancelled: false };
      activeTurns.set(turnId, state);
      void (async () => {
        if (/Request:\s*permission approval/i.test(prompt)) {
          notify("item/started", {
            threadId: sessionId,
            turnId,
            item: {
              type: "commandExecution",
              id: randomUUID(),
              command: "uv run subliminal",
              commandActions: [],
              cwd: process.cwd(),
              status: "inProgress",
            },
          });
          const decision = await new Promise((resolve) => {
            const id = nextClientRequestId++;
            clientRequests.set(id, resolve);
            process.stdout.write(`${JSON.stringify({ id, method: "item/commandExecution/requestApproval", params: {
              threadId: sessionId, turnId, itemId: randomUUID(), command: ["uv", "run", "subliminal"], cwd: process.cwd(),
            } })}\n`);
          });
          if (decision?.decision !== "accept") throw new Error("fixture approval was denied");
        }
        const completion = /Request:\s*permission approval/i.test(prompt)
          ? { ok: true, message: "Provider operation approved." }
          : await completePrompt(prompt);
        if (state.cancelled) return;
        activeTurns.delete(turnId);
        if (!completion.ok) {
          notify("turn/completed", { turn: { id: turnId, status: "failed", error: { message: completion.error } } });
          return;
        }
        notify("item/completed", {
          threadId: sessionId,
          turnId,
          item: { type: "agentMessage", id: randomUUID(), text: JSON.stringify({ message: completion.message }) },
        });
        notify("turn/completed", { turn: { id: turnId, status: "completed", error: null } });
      })().catch((error) => notify("turn/completed", {
        turn: { id: turnId, status: "failed", error: { message: error.message } },
      }));
      return;
    }
    if (message.method === "turn/interrupt") {
      const turnId = message.params?.turnId;
      const state = activeTurns.get(turnId);
      if (state) {
        state.cancelled = true;
        activeTurns.delete(turnId);
      }
      reply(message.id, {});
      notify("turn/completed", { turn: { id: turnId, status: "interrupted", error: null } });
    }
  });
}

async function runClaudeStream() {
  requireArgs(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--json-schema"]);
  const sessionId = flagValue("--session-id");
  if (!sessionId) throw new Error("Claude stream did not receive --session-id");
  validateClaudePermissions();
  writeMarker("claude-code", { staticSeen: false });
  await readLines(process.stdin, async (message) => {
    if (message.type !== "user") return;
    const prompt = message.message?.content?.find((part) => part.type === "text")?.text ?? "";
    validatePrompt(prompt, "claude-code");
    let completion;
    if (/Request:\s*permission approval/i.test(prompt)) {
      const decision = await requestFilesystemApproval("claude");
      completion = decision.approved
        ? { ok: true, message: "Provider operation approved." }
        : { ok: false, error: "fixture approval was denied" };
    } else {
      completion = await completePrompt(prompt);
    }
    process.stdout.write(`${JSON.stringify({
      type: "result",
      subtype: completion.ok ? "success" : "error",
      is_error: !completion.ok,
      result: completion.ok ? JSON.stringify({ message: completion.message }) : completion.error,
      structured_output: completion.ok ? { message: completion.message } : undefined,
      session_id: sessionId,
    })}\n`);
  });
}

async function runOpenCodeServer() {
  const port = Number(flagValue("--port"));
  if (!port) throw new Error("OpenCode server did not receive --port");
  validateOpenCodeConfig();
  writeMarker("opencode", { staticSeen: false });
  const streams = new Set();
  const jobs = new Map();
  const permissions = new Map();
  const emit = (event) => {
    for (const response of streams) response.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  const server = createServer(async (request, response) => {
    const body = await readBody(request);
    if (request.url === "/global/health") return json(response, 200, { healthy: true, version: "fixture" });
    if (request.url === "/event" && request.method === "GET") {
      response.writeHead(200, { "Content-Type": "text/event-stream", Connection: "keep-alive" });
      streams.add(response);
      response.write(`data: ${JSON.stringify({ type: "server.connected", properties: {} })}\n\n`);
      request.on("close", () => streams.delete(response));
      return;
    }
    if (request.url === "/session" && request.method === "POST") {
      return json(response, 200, { id: `ses_${randomUUID().replaceAll("-", "")}`, title: body?.title });
    }
    if (request.url === "/instance/dispose" && request.method === "POST") {
      json(response, 200, true);
      setImmediate(() => server.close());
      return;
    }
    const abortMatch = request.url?.match(/^\/session\/([^/]+)\/abort$/);
    if (abortMatch && request.method === "POST") {
      const sessionId = decodeURIComponent(abortMatch[1]);
      const job = jobs.get(sessionId);
      if (job) job.cancelled = true;
      return json(response, 200, true);
    }
    const promptMatch = request.url?.match(/^\/session\/([^/]+)\/prompt_async$/);
    if (promptMatch && request.method === "POST") {
      const sessionId = decodeURIComponent(promptMatch[1]);
      const prompt = body?.parts?.find((part) => part.type === "text")?.text ?? "";
      validatePrompt(prompt, "opencode");
      const job = { cancelled: false };
      jobs.set(sessionId, job);
      response.writeHead(204); response.end();
      void (async () => {
        if (/Request:\s*permission approval/i.test(prompt)) {
          const permissionId = randomUUID();
          const approved = new Promise((resolve) => permissions.set(permissionId, resolve));
          emit({ type: "permission.asked", properties: {
            id: permissionId, sessionID: sessionId, permission: "bash", patterns: ["uv run subliminal"], metadata: {},
          } });
          if (!await approved) job.cancelled = true;
        }
        if (/Request:\s*slow cancel/i.test(prompt)) {
          const deadline = Date.now() + 5000;
          while (!job.cancelled && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (!job.cancelled) {
          const completion = /Request:\s*permission approval/i.test(prompt)
            ? { ok: true, message: "Provider operation approved." }
            : await completePrompt(prompt);
          if (completion.ok) emit({ type: "message.part.updated", properties: {
            part: { type: "text", sessionID: sessionId, text: JSON.stringify({ message: completion.message }), time: { end: Date.now() } },
          } });
          else emit({ type: "session.error", properties: { sessionID: sessionId, error: { data: { message: completion.error } } } });
        }
        emit({ type: "session.status", properties: { sessionID: sessionId, status: { type: "idle" } } });
        jobs.delete(sessionId);
      })();
      return;
    }
    const permissionMatch = request.url?.match(/^\/permission\/([^/]+)\/reply$/);
    if (permissionMatch && request.method === "POST") {
      const resolve = permissions.get(decodeURIComponent(permissionMatch[1]));
      if (resolve) {
        permissions.delete(decodeURIComponent(permissionMatch[1]));
        resolve(body?.reply === "once");
      }
      return json(response, 200, true);
    }
    json(response, 404, { error: "not found" });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  await new Promise((resolve) => server.once("close", resolve));
}

async function runOneShot() {
  const prompt = await readAll(process.stdin) || args.at(-1) || "";
  const adapter = args.includes("--attach") ? "opencode" : adapterFromPrompt(prompt);
  if (args.includes("--attach")) validatePrompt(prompt, adapter);
  validateLegacyArgs(prompt, adapter);
  const completion = await completePrompt(prompt);
  if (!completion.ok) {
    process.stderr.write(`${completion.error}\n`);
    process.exitCode = 2;
    return;
  }
  if (adapter === "codex-cli") {
    const outputPath = flagValue("--output-last-message");
    writeFileSync(outputPath, `${JSON.stringify({ message: completion.message })}\n`);
    process.stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: randomUUID() })}\n`);
  } else if (adapter === "claude-code") {
    process.stdout.write(`${JSON.stringify({ message: completion.message, session_id: flagValue("--session-id") ?? flagValue("--resume") })}\n`);
  } else {
    process.stdout.write(`${JSON.stringify({
      type: "text",
      sessionID: flagValue("--session") ?? `ses_${randomUUID().replaceAll("-", "")}`,
      part: { text: JSON.stringify({ message: completion.message }) },
    })}\n`);
  }
}

async function completePrompt(prompt) {
  if (/Request:\s*slow cancel/i.test(prompt)) {
    if (args.includes("--attach")) {
      const abortPath = openCodeAbortPath(flagValue("--session"));
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !existsSync(abortPath)) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (existsSync(abortPath)) unlinkSync(abortPath);
      return { ok: false, error: "fixture turn aborted" };
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  if (/Request:\s*slow pause/i.test(prompt)) await new Promise((resolve) => setTimeout(resolve, 750));
  if (/Request:\s*session continuity/i.test(prompt)) return { ok: true, message: "Provider session continued." };
  if (/Request:\s*invalid command/i.test(prompt)) {
    const before = runTool(["get-property", "pause"]);
    const rejected = runToolDirect(["command", JSON.stringify(["cycle", "pause", "sideways"])]);
    const after = runTool(["get-property", "pause"]);
    if (rejected.ok || !/cycle direction/.test(rejected.error ?? "") || after.result?.value !== before.result?.value) {
      return { ok: false, error: `invalid command was not rejected safely: ${JSON.stringify({ before, rejected, after })}` };
    }
    return { ok: true, message: "Invalid command rejected." };
  }
  if (/Request:\s*add subtitle/i.test(prompt)) {
    const subtitlePath = join(process.cwd(), "fixture-agent-subtitle.srt");
    writeFileSync(subtitlePath, "1\n00:00:00,000 --> 00:00:05,000\nmpv-agent fixture subtitle\n");
    const added = runToolDirect(["command", JSON.stringify(["sub-add", subtitlePath, "select", "Fixture subtitle", "en"])]);
    if (!added.ok) return { ok: false, error: `sub-add failed: ${JSON.stringify(added)}` };
    return { ok: true, message: "Subtitle file added through validated mpv command." };
  }
  if (/Request:\s*secondary position/i.test(prompt)) {
    const positioned = runTool(["set-property", "secondary-sub-pos", "12"]);
    if (!positioned.ok) return { ok: false, error: `secondary-sub-pos failed: ${JSON.stringify(positioned)}` };
    return { ok: true, message: "Secondary subtitle position changed." };
  }
  if (/Request:\s*guarded escalation/i.test(prompt)) {
    const rejected = runToolDirect(["command", JSON.stringify(["run", "should-not-execute"])]);
    if (rejected.ok || !/mpv_access=guarded/.test(rejected.error ?? "")) {
      return { ok: false, error: `guarded command was not rejected: ${JSON.stringify(rejected)}` };
    }
    return { ok: true, message: "Guarded command rejected." };
  }

  const read = runTool(["get-property", "pause"]);
  if (!read.ok) return { ok: false, error: `get-property failed: ${JSON.stringify(read)}` };
  const pauseValue = /Request:\s*resume/i.test(prompt) ? "false" : "true";
  const write = runTool(["set-property", "pause", pauseValue]);
  if (!write.ok) return { ok: false, error: `set-property failed: ${JSON.stringify(write)}` };
  if (/Request:\s*double mutation/i.test(prompt)) {
    const rejected = runTool(["set-property", "pause", "false"]);
    if (rejected.ok || !/max_actions/.test(rejected.error ?? "")) {
      return { ok: false, error: `second mutation was not rejected: ${JSON.stringify(rejected)}` };
    }
  }
  const mode = write.result?.executed ? "executed" : "queued";
  return { ok: true, message: `Provider agent ${mode} pause.` };
}

function validatePrompt(prompt, adapter) {
  if (!prompt.includes(`running as ${adapter}`)) {
    const marker = markerState(adapter);
    if (!marker.staticSeen) throw new Error(`${adapter} did not receive static instructions on its first turn`);
  }
  const marker = markerState(adapter);
  const hasStatic = prompt.includes(`running as ${adapter}`);
  if (marker.staticSeen && hasStatic) throw new Error(`${adapter} repeated static instructions after its first turn`);
  if (hasStatic) marker.staticSeen = true;
  writeMarker(adapter, marker);
  if (prompt.includes('"name": "test-config"') && !prompt.includes("Readable mpv configuration paths:")) {
    throw new Error("adapter prompt did not expose discovered configuration paths");
  }
  if (/Request:\s*instruction extension/i.test(prompt)
      && !prompt.includes("Prefer the configured instruction marker.")) {
    throw new Error("adapter prompt did not include the user instruction extension");
  }
  if (/Continue the existing conversation|This is the first user turn|Tool workspace:/.test(prompt)) {
    throw new Error("adapter prompt included helper-managed history or private workspace narration");
  }
}

function validateCodexMcpConfig() {
  const configs = args.flatMap((arg, index) => args[index - 1] === "--config" ? [arg] : []);
  if (!configs.some((value) => value.startsWith("mcp_servers.mpv_agent.command="))
    || !configs.some((value) => value.includes("mpv-agent-mcp.js"))
    || !configs.includes('mcp_servers.mpv_agent.default_tools_approval_mode="approve"')
    || !configs.some((value) => value.startsWith("mcp_servers.mpv_agent.env={MPV_AGENT_TOOL_DIR="))) {
    throw new Error("Codex app-server did not configure the session-scoped MCP server");
  }
}

function validateCodexPermissions(params) {
  const unrestricted = process.env.MPV_AGENT_ACCESS === "unrestricted";
  const type = params.sandboxPolicy?.type ?? params.sandbox;
  if (unrestricted && !["dangerFullAccess", "danger-full-access"].includes(type)) throw new Error("Codex unrestricted sandbox was not enabled");
  if (!unrestricted && !["workspaceWrite", "workspace-write"].includes(type)) throw new Error("Codex restricted sandbox was not enabled");
  if (!unrestricted && params.approvalPolicy !== "on-request") throw new Error("Codex restricted approvals were not enabled");
}

function validateClaudePermissions() {
  const unrestricted = process.env.MPV_AGENT_ACCESS === "unrestricted";
  if (unrestricted) requireArgs(["--dangerously-skip-permissions", "bypassPermissions"]);
  else {
    requireArgs(["default", "--mcp-config", "--permission-prompt-tool", "mcp__mpv_agent_approval__approval_prompt"]);
    if (!args.some((arg) => arg.startsWith("--allowedTools=") && arg.includes("Read"))) {
      throw new Error("Claude restricted tool allowlist is missing");
    }
  }
}

function validateOpenCodeConfig() {
  const config = JSON.parse(readFileSync(process.env.OPENCODE_CONFIG, "utf8"));
  const unrestricted = process.env.MPV_AGENT_ACCESS === "unrestricted";
  if (unrestricted && config.permission !== "allow") throw new Error("OpenCode unrestricted permissions were not enabled");
  if (!unrestricted && config.permission?.read !== "allow") throw new Error("OpenCode restricted reads were not enabled");
}

function validateLegacyArgs(prompt, adapter) {
  if (adapter === "codex-cli") requireArgs(["--output-schema", "--output-last-message", "--json"]);
  if (adapter === "claude-code") requireArgs(["--json-schema"]);
  if (adapter === "opencode") requireArgs(["--format", "json"]);
  if (prompt.includes('"name": "test-config"') && !prompt.includes("Readable mpv configuration paths:")) {
    throw new Error("adapter prompt did not expose discovered configuration paths");
  }
}

function runTool(toolArgs) {
  const launcher = join(
    process.env.MPV_AGENT_TOOL_DIR,
    process.platform === "win32" ? "mpv-agent-tool.cmd" : "mpv-agent-tool",
  );
  const result = spawnSync(launcher, toolArgs, {
    encoding: "utf8", env: process.env, shell: process.platform === "win32",
  });
  try { return JSON.parse(result.stdout); }
  catch { return { ok: false, error: result.stderr || result.stdout || `exit ${result.status}` }; }
}

function runToolDirect(toolArgs) {
  const result = spawnSync(process.env.MPV_AGENT_TOOL_NODE, [process.env.MPV_AGENT_TOOL_SCRIPT, ...toolArgs], {
    encoding: "utf8", env: process.env,
  });
  try { return JSON.parse(result.stdout); }
  catch { return { ok: false, error: result.stderr || result.stdout || `exit ${result.status}` }; }
}

async function requestFilesystemApproval(provider) {
  const dir = process.env.MPV_AGENT_TOOL_DIR;
  const id = randomUUID();
  const requests = join(dir, "requests");
  const responses = join(dir, "responses");
  mkdirSync(requests, { recursive: true });
  mkdirSync(responses, { recursive: true });
  const temp = join(requests, `${id}.tmp`);
  writeFileSync(temp, JSON.stringify({
    id, type: "approval", provider, kind: "command", title: "Run subtitle downloader",
    summary: "uv run subliminal", details: "fixture command",
  }));
  renameSync(temp, join(requests, `${id}.json`));
  const response = join(responses, `${id}.json`);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (existsSync(response)) return JSON.parse(readFileSync(response, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return { approved: false, reason: "fixture approval timed out" };
}

function markerPath(adapter) { return join(process.cwd(), `.fixture-${adapter}-runtime.json`); }
function openCodeAbortPath(sessionId) { return join(process.cwd(), `.fixture-opencode-abort-${sessionId}`); }
function markerState(adapter) {
  const path = markerPath(adapter);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { staticSeen: false };
}
function writeMarker(adapter, state) { writeFileSync(markerPath(adapter), JSON.stringify(state)); }

function adapterFromPrompt(prompt) {
  for (const adapter of ["codex-cli", "claude-code", "opencode"]) {
    if (prompt.includes(`running as ${adapter}`)) return adapter;
  }
  throw new Error("fixture could not determine adapter from prompt");
}

function flagValue(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function requireArgs(expected) {
  for (const value of expected) if (!args.includes(value)) throw new Error(`adapter argument '${value}' is missing`);
}

function reply(id, result) { process.stdout.write(`${JSON.stringify({ id, result })}\n`); }
function notify(method, params) { process.stdout.write(`${JSON.stringify({ method, params })}\n`); }

async function readLines(stream, callback) {
  stream.setEncoding("utf8");
  let buffer = "";
  for await (const chunk of stream) {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) await callback(JSON.parse(line));
  }
}

async function readAll(stream) {
  let data = "";
  stream.setEncoding("utf8");
  for await (const chunk of stream) data += chunk;
  return data;
}

async function readBody(request) {
  const data = await readAll(request);
  if (!data.trim()) return undefined;
  return JSON.parse(data);
}

function json(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
  response.end(payload);
}
