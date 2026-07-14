import { boundedText } from "./protocol-limits.js";

export function startStdioMcpServer({ serverInfo, tools, callTool }) {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) void handleLine(line);
  });
  process.stdin.resume();

  async function handleLine(line) {
    let request;
    try { request = JSON.parse(line); }
    catch { write(errorResponse(null, -32700, "Parse error")); return; }
    if (!Object.hasOwn(request, "id")) return;
    try {
      if (request.method === "initialize") {
        write({
          jsonrpc: "2.0",
          id: request.id,
          result: {
            protocolVersion: request.params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: { listChanged: false } },
            serverInfo,
          },
        });
      } else if (request.method === "ping") {
        write({ jsonrpc: "2.0", id: request.id, result: {} });
      } else if (request.method === "tools/list") {
        write({ jsonrpc: "2.0", id: request.id, result: { tools } });
      } else if (request.method === "tools/call") {
        const result = await callTool(request.params?.name, request.params?.arguments ?? {});
        write({ jsonrpc: "2.0", id: request.id, result });
      } else {
        write(errorResponse(request.id, -32601, `Method not found: ${request.method}`));
      }
    } catch (cause) {
      write(errorResponse(request.id, -32603, boundedText(cause.message ?? cause)));
    }
  }
}

export function toolContent(ok, text) {
  return { content: [{ type: "text", text: String(text) }], isError: !ok };
}

function errorResponse(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function write(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
