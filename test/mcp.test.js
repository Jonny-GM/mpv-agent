import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_SCRIPT = join(__dirname, "..", "bin", "mpv-agent-mcp.js");

test("request-scoped MCP server exposes mpv tools and relays a live result", async () => {
  const toolDir = await mkdtemp(join(tmpdir(), "mpv-agent-mcp-test-"));
  await mkdir(join(toolDir, "requests"));
  await mkdir(join(toolDir, "responses"));
  const child = spawn(process.execPath, [MCP_SCRIPT], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      MPV_AGENT_TOOL_DIR: toolDir,
      MPV_AGENT_TOOL_TIMEOUT_MS: "3000",
    },
  });
  const messages = lineMessages(child.stdout);

  try {
    send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    const initialized = await messages.next(1);
    assert.equal(initialized.result.serverInfo.name, "mpv-agent");

    send(child, { jsonrpc: "2.0", method: "notifications/initialized" });
    send(child, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const list = await messages.next(2);
    assert.deepEqual(list.result.tools.map((tool) => tool.name), [
      "mpv_get_property",
      "mpv_set_property",
      "mpv_command",
      "mpv_show_osd",
    ]);

    send(child, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "mpv_set_property", arguments: { property: "sub-delay", value: 1 } },
    });
    const requestPath = await waitForRequest(toolDir);
    const request = JSON.parse(await readFile(requestPath, "utf8"));
    assert.deepEqual(
      { type: request.type, property: request.property, value: request.value },
      { type: "set_property", property: "sub-delay", value: 1 },
    );
    await writeFile(join(toolDir, "responses", `${request.id}.json`), `${JSON.stringify({
      ok: true,
      result: { executed: true, property: "sub-delay", value: 1 },
    })}\n`);

    const result = await messages.next(3);
    assert.equal(result.result.isError, false);
    assert.deepEqual(JSON.parse(result.result.content[0].text), {
      executed: true,
      property: "sub-delay",
      value: 1,
    });
  } finally {
    child.kill();
    await rm(toolDir, { recursive: true, force: true });
  }
});

function send(child, message) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

function lineMessages(stream) {
  let buffer = "";
  const queued = [];
  const waiters = [];
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      const waiterIndex = waiters.findIndex((waiter) => waiter.id === message.id);
      if (waiterIndex >= 0) {
        waiters.splice(waiterIndex, 1)[0].resolve(message);
      } else {
        queued.push(message);
      }
    }
  });
  return {
    next(id) {
      const index = queued.findIndex((message) => message.id === id);
      if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for MCP response ${id}`)), 3000);
        waiters.push({
          id,
          resolve(message) {
            clearTimeout(timer);
            resolve(message);
          },
        });
      });
    },
  };
}

async function waitForRequest(toolDir) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const entry = (await readdir(join(toolDir, "requests"))).find((name) => name.endsWith(".json"));
    if (entry) return join(toolDir, "requests", entry);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for MCP tool request");
}
