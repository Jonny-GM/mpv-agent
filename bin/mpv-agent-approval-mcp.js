#!/usr/bin/env node

import {
  boundedText,
  MAX_APPROVAL_DETAILS_CHARS,
  MAX_APPROVAL_SUMMARY_CHARS,
  positiveInteger,
} from "../src/protocol-limits.js";
import { PROJECT_VERSION } from "../src/project.js";
import { startStdioMcpServer, toolContent } from "../src/stdio-mcp-server.js";
import { sendToolRequest } from "../src/tool-mailbox.js";

const APPROVAL_TOOL = {
  name: "approval_prompt",
  description: "Ask the active mpv user whether a provider tool call may run once.",
  inputSchema: {
    type: "object",
    additionalProperties: true,
    properties: { tool_name: { type: "string" }, input: { type: "object" } },
    required: ["tool_name", "input"],
  },
};

startStdioMcpServer({
  serverInfo: { name: "mpv-agent-approval", version: PROJECT_VERSION },
  tools: [APPROVAL_TOOL],
  callTool,
});

async function callTool(name, args) {
  if (name !== APPROVAL_TOOL.name) {
    return toolContent(false, `Unknown approval tool '${boundedText(name)}'.`);
  }
  let response;
  try {
    response = await sendToolRequest(
      process.env.MPV_AGENT_TOOL_DIR,
      {
        type: "approval",
        provider: "claude",
        kind: kindForTool(args.tool_name),
        title: `${boundedText(args.tool_name || "Tool", 100)} requires approval`,
        summary: summarize(args.tool_name, args.input),
        details: boundedText(JSON.stringify(args.input ?? {}), MAX_APPROVAL_DETAILS_CHARS),
      },
      positiveInteger(process.env.MPV_AGENT_TOOL_TIMEOUT_MS, 30000),
    );
  } catch (error) {
    response = { approved: false, reason: error.message };
  }
  const payload = response.approved
    ? { behavior: "allow", updatedInput: args.input ?? {} }
    : { behavior: "deny", message: response.reason ?? "Denied by the user." };
  return toolContent(true, JSON.stringify(payload));
}

function kindForTool(name) {
  const value = String(name ?? "").toLowerCase();
  if (value.includes("bash") || value.includes("shell")) return "command";
  if (value.includes("write") || value.includes("edit")) return "file";
  if (value.includes("web") || value.includes("fetch")) return "network";
  return "tool";
}

function summarize(name, input) {
  const tool = String(name || "provider tool");
  const detail = input?.command ?? input?.file_path ?? input?.path ?? input?.url;
  const summary = detail ? `${tool}: ${String(detail)}` : `Run ${tool} once.`;
  return boundedText(summary, MAX_APPROVAL_SUMMARY_CHARS);
}
