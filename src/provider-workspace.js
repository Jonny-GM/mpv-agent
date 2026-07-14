import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { boundedText, MAX_TOOL_RESULT_BYTES } from "./protocol-limits.js";
import { resetToolMailbox, writeToolResponse } from "./tool-mailbox.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TOOL_SCRIPT = resolve(__dirname, "..", "bin", "mpv-agent-tool.js");
const MCP_SCRIPT = resolve(__dirname, "..", "bin", "mpv-agent-mcp.js");
const APPROVAL_MCP_SCRIPT = resolve(__dirname, "..", "bin", "mpv-agent-approval-mcp.js");

export async function createProviderWorkspace(
  request, timeoutMs, toolGateway, workspaceRoot, options = {}, agentSession = {},
) {
  const dir = join(workspaceRoot, "tool");
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(dir, { recursive: true });
  await resetToolMailbox(dir);
  await writeToolLauncher(dir);
  const readDirs = await configReadDirectories(request.context ?? {});
  await writeOpenCodeConfig(dir, readDirs, options);
  const claudeMcpConfigPath = join(dir, "claude-approval-mcp.json");
  await writeFile(claudeMcpConfigPath, `${JSON.stringify({
    mcpServers: {
      mpv_agent_approval: {
        command: process.execPath,
        args: [APPROVAL_MCP_SCRIPT],
        env: {
          MPV_AGENT_TOOL_DIR: dir,
          MPV_AGENT_TOOL_TIMEOUT_MS: String(timeoutMs),
        },
      },
    },
  })}\n`);
  const workspace = {
    dir,
    cwd: workspaceRoot,
    readDirs,
    timeoutMs,
    seedId: agentSession.seedId,
    mcpScript: MCP_SCRIPT,
    claudeMcpConfigPath,
    agent_access: options.agent_access ?? "restricted",
    toolGateway,
    processed: new Set(),
  };
  workspace.env = toolEnvironment(process.env, workspace);
  return workspace;
}

export function startToolPoller(workspace) {
  let stopped = false;
  let active = Promise.resolve();
  const tick = () => {
    if (!stopped) active = active.then(() => processToolRequests(workspace)).catch(() => {});
  };
  const interval = setInterval(tick, 25);
  tick();
  return {
    stop() {
      stopped = true;
      clearInterval(interval);
    },
    get done() {
      return active;
    },
  };
}

export { resetToolMailbox as resetProviderTransport };

async function processToolRequests(workspace) {
  const requestDir = join(workspace.dir, "requests");
  const entries = await readdir(requestDir);
  await Promise.all(entries
    .filter((entry) => entry.endsWith(".json") && !workspace.processed.has(entry))
    .map(async (entry) => {
      workspace.processed.add(entry);
      let request;
      try {
        request = JSON.parse(await readFile(join(requestDir, entry), "utf8"));
      } catch {
        return;
      }
      const response = await handleToolRequest(request, workspace);
      await writeToolResponse(workspace.dir, request.id, response);
    }));
}

async function handleToolRequest(request, workspace) {
  if (typeof request.id !== "string" || !request.id) {
    return { ok: false, error: "tool request id must be a string" };
  }
  if (request.type === "approval") {
    if (!workspace.toolGateway?.requestApproval) {
      return { approved: false, reason: "Interactive approval is unavailable." };
    }
    return workspace.toolGateway.requestApproval({
      provider: request.provider,
      kind: request.kind,
      title: request.title,
      summary: request.summary,
      details: request.details,
    }, workspace.timeoutMs);
  }
  if (!workspace.toolGateway) {
    return { ok: false, error: "mpv tool gateway is unavailable" };
  }
  const response = await workspace.toolGateway.execute(toGatewayRequest(request), workspace.timeoutMs);
  return boundedToolResponse(response);
}

function toGatewayRequest(request) {
  if (request.type === "get_property") return { type: "get_property", property: request.property };
  if (request.type === "set_property") {
    return { type: "set_property", property: request.property, value: request.value };
  }
  if (request.type === "command") return { type: "command", command: request.command };
  if (request.type === "show_osd") return { type: "show_osd", message: request.message };
  return { type: request.type };
}

async function writeToolLauncher(dir) {
  if (process.platform === "win32") {
    await writeFile(join(dir, "mpv-agent-tool.cmd"),
      `@echo off\r\n"${cmdEscape(process.execPath)}" "${cmdEscape(TOOL_SCRIPT)}" %*\r\n`);
    return;
  }
  const launcher = join(dir, "mpv-agent-tool");
  await writeFile(launcher, `#!/bin/sh\nexec ${quotePosix(process.execPath)} ${quotePosix(TOOL_SCRIPT)} "$@"\n`);
  await chmod(launcher, 0o700);
}

async function writeOpenCodeConfig(dir, readDirs, options) {
  const externalDirectories = Object.fromEntries(
    readDirs.map((path) => [`${path.replaceAll("\\", "/")}/**`, "allow"]),
  );
  const config = options.agent_access === "unrestricted" ? {
    $schema: "https://opencode.ai/config.json",
    permission: "allow",
  } : {
    $schema: "https://opencode.ai/config.json",
    permission: {
      "*": "ask",
      bash: { "*": "ask", "mpv-agent-tool *": "allow" },
      read: "allow",
      glob: "allow",
      grep: "allow",
      edit: "ask",
      external_directory: readDirs.length > 0 ? { "*": "ask", ...externalDirectories } : "ask",
      webfetch: "ask",
      websearch: "ask",
      task: "ask",
      question: "deny",
    },
  };
  await writeFile(join(dir, "opencode.json"), `${JSON.stringify(config)}\n`);
}

async function configReadDirectories(context) {
  const directories = [];
  for (const entry of context.config_paths ?? []) {
    if (!entry || typeof entry.path !== "string" || !entry.path) continue;
    try {
      const info = await stat(entry.path);
      directories.push(info.isDirectory() ? entry.path : dirname(entry.path));
    } catch {
      // A path can disappear between snapshot collection and provider startup.
    }
  }
  return [...new Set(directories)];
}

function toolEnvironment(baseEnv, workspace) {
  return {
    ...baseEnv,
    PATH: `${workspace.dir}${delimiter}${baseEnv.PATH ?? ""}`,
    MPV_AGENT_TOOL_DIR: workspace.dir,
    MPV_AGENT_TOOL_TIMEOUT_MS: String(workspace.timeoutMs),
    MPV_AGENT_TOOL_NODE: process.execPath,
    MPV_AGENT_TOOL_SCRIPT: TOOL_SCRIPT,
    MPV_AGENT_MCP_SCRIPT: MCP_SCRIPT,
    OPENCODE_CONFIG: join(workspace.dir, "opencode.json"),
    MPV_AGENT_ACCESS: workspace.agent_access,
  };
}

function boundedToolResponse(response) {
  if (!response?.ok) return { ok: false, error: boundedText(response?.error ?? "tool request failed") };
  let size;
  try {
    size = Buffer.byteLength(JSON.stringify(response.result ?? null));
  } catch {
    size = Number.POSITIVE_INFINITY;
  }
  if (size > MAX_TOOL_RESULT_BYTES) return { ok: false, error: "mpv tool result exceeds 16 KiB" };
  return { ok: true, result: response.result ?? null };
}

function cmdEscape(value) {
  return String(value).replaceAll('"', '""');
}

function quotePosix(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}
