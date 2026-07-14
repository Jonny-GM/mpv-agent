#!/usr/bin/env node

import { positiveInteger } from "../src/protocol-limits.js";
import { sendToolRequest } from "../src/tool-mailbox.js";

async function main(args, stdout, stderr) {
  const toolDir = process.env.MPV_AGENT_TOOL_DIR;
  if (!toolDir) {
    throw new Error("MPV_AGENT_TOOL_DIR is not set");
  }

  const request = toolRequest(args);
  const timeoutMs = positiveInteger(process.env.MPV_AGENT_TOOL_TIMEOUT_MS, 30000);
  const response = await sendToolRequest(toolDir, request, timeoutMs);
  stdout.write(`${JSON.stringify(response)}\n`);
  if (!response.ok) {
    process.exitCode = 1;
    if (response.error) {
      stderr.write(`${response.error}\n`);
    }
  }
}

function toolRequest(args) {
  const command = args[0] ?? "";

  if (command === "get-property") {
    const property = args[1] ?? "";
    if (!property) {
      throw new Error("usage: mpv-agent-tool get-property <name>");
    }
    return { type: "get_property", property };
  }

  if (command === "set-property") {
    const property = args[1] ?? "";
    if (!property || args.length < 3) {
      throw new Error("usage: mpv-agent-tool set-property <name> <json-value>");
    }
    return { type: "set_property", property, value: parseJsonValue(args.slice(2).join(" ")) };
  }

  if (command === "command") {
    if (args.length < 2) {
      throw new Error("usage: mpv-agent-tool command <json-array>");
    }
    const value = parseJsonValue(args.slice(1).join(" "));
    if (!Array.isArray(value)) {
      throw new Error("mpv-agent-tool command requires a JSON array");
    }
    return { type: "command", command: value };
  }

  if (command === "show-osd") {
    const message = args.slice(1).join(" ");
    if (!message) {
      throw new Error("usage: mpv-agent-tool show-osd <message>");
    }
    return { type: "show_osd", message };
  }

  throw new Error("usage: mpv-agent-tool <get-property|set-property|command|show-osd> ...");
}

function parseJsonValue(value) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`invalid JSON value '${value}'`);
  }
}

main(process.argv.slice(2), process.stdout, process.stderr)
  .catch((error) => {
    process.stderr.write(`mpv-agent-tool: ${error.message}\n`);
    process.exitCode = 1;
  });
