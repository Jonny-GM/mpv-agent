#!/usr/bin/env node

import { boundedText, positiveInteger } from "../src/protocol-limits.js";
import { PROJECT_NAME, PROJECT_VERSION } from "../src/project.js";
import { startStdioMcpServer, toolContent } from "../src/stdio-mcp-server.js";
import { sendToolRequest } from "../src/tool-mailbox.js";

const TOOLS = [
  {
    name: "mpv_get_property",
    description: "Read an allowed property from the active mpv session.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { property: { type: "string", minLength: 1 } },
      required: ["property"],
    },
  },
  {
    name: "mpv_set_property",
    description: "Set an allowed property in the active mpv session after Lua validates it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { property: { type: "string", minLength: 1 }, value: {} },
      required: ["property", "value"],
    },
  },
  {
    name: "mpv_command",
    description: "Run an allowed mpv command array after Lua validates it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { command: { type: "array", minItems: 1 } },
      required: ["command"],
    },
  },
  {
    name: "mpv_show_osd",
    description: "Show a short message in the active mpv window after Lua validates it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { message: { type: "string", minLength: 1 } },
      required: ["message"],
    },
  },
];

startStdioMcpServer({
  serverInfo: { name: PROJECT_NAME, version: PROJECT_VERSION },
  tools: TOOLS,
  callTool,
});

async function callTool(name, args) {
  let request;
  if (name === "mpv_get_property" && nonEmptyString(args.property)) {
    request = { type: "get_property", property: args.property };
  } else if (name === "mpv_set_property" && nonEmptyString(args.property) && Object.hasOwn(args, "value")) {
    request = { type: "set_property", property: args.property, value: args.value };
  } else if (name === "mpv_command" && Array.isArray(args.command) && args.command.length > 0) {
    request = { type: "command", command: args.command };
  } else if (name === "mpv_show_osd" && nonEmptyString(args.message)) {
    request = { type: "show_osd", message: args.message };
  } else {
    return toolContent(false, `Invalid arguments for MCP tool '${boundedText(name)}'.`);
  }

  const timeoutMs = positiveInteger(process.env.MPV_AGENT_TOOL_TIMEOUT_MS, 30000);
  const response = await sendToolRequest(process.env.MPV_AGENT_TOOL_DIR, request, timeoutMs);
  return response.ok
    ? toolContent(true, JSON.stringify(response.result ?? null))
    : toolContent(false, boundedText(response.error ?? "mpv tool request failed"));
}

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}
