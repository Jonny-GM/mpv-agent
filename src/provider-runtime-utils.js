import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import {
  boundedFinalMessage,
  boundedText,
  MAX_ERROR_CHARS,
  MAX_STATUS_CHARS,
} from "./protocol-limits.js";

export function childOptions(workspace) {
  return {
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    env: workspace.env,
    cwd: workspace.cwd,
    windowsHide: true,
  };
}

export function bindLineStream(stream, onLine) {
  stream.setEncoding("utf8");
  let buffer = "";
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) onLine(line.trim());
  });
}

export function bindStderr(stream, onData) {
  stream.setEncoding("utf8");
  stream.on("data", onData);
}

export function bindChildFailure(runtime, label) {
  runtime.child.on("error", (error) => runtimeFailed(runtime, new Error(`${label} failed: ${error.message}`)));
  runtime.child.on("exit", (code, signal) => {
    if (!runtime.alive) return;
    runtimeFailed(runtime, new Error(`${label} exited${signal ? ` with ${signal}` : ` with status ${code}`}.`));
  });
}

export function waitForSpawn(child, label) {
  if (child.pid) return Promise.resolve();
  return new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", (error) => reject(new Error(`${label} failed: ${error.message}`)));
  });
}

export async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  let timer;
  const exited = new Promise((resolve) => child.once("close", resolve));
  child.stdin?.end?.();
  if (!child.killed) child.kill();
  try {
    await Promise.race([
      exited,
      new Promise((resolve) => { timer = setTimeout(resolve, 2000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function httpJson(baseUrl, method, path, body, username, password) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const payload = body === undefined ? "" : JSON.stringify(body);
    const request = httpRequest({
      method,
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      headers: {
        Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
        ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
      },
      timeout: 3000,
    }, (response) => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { data += chunk; });
      response.on("end", () => {
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`HTTP ${response.statusCode}: ${bounded(data)}`));
          return;
        }
        if (!data.trim()) resolve({});
        else {
          try { resolve(JSON.parse(data)); }
          catch { reject(new Error("Provider server returned malformed JSON.")); }
        }
      });
    });
    request.on("timeout", () => request.destroy(new Error("Provider server request timed out.")));
    request.on("error", reject);
    request.end(payload);
  });
}

export async function waitForHttp(runtime, path, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (!runtime.alive) throw new Error("Provider server exited during startup.");
    try {
      await runtime.http("GET", path);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`Provider server did not become ready: ${lastError?.message ?? "timeout"}`);
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

export function itemText(item) {
  if (typeof item.text === "string") return item.text;
  if (Array.isArray(item.content)) return item.content.map((part) => part.text ?? "").join("");
  return undefined;
}

export function claudeEventText(event) {
  const content = event.message?.content;
  if (!Array.isArray(content)) return undefined;
  return content.filter((part) => part.type === "text").map((part) => part.text).join("");
}

export function messageFromText(value) {
  if (typeof value !== "string") return undefined;
  return messageFromObject(parseJson(value));
}

export function messageFromObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) && typeof value.message === "string"
    ? boundedFinalMessage(value.message)
    : undefined;
}

export function parseJson(value) {
  try { return JSON.parse(value); }
  catch { return undefined; }
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

export function withTimeout(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export function failure(message, diagnostic = "") {
  return { ok: false, message: bounded(message, MAX_STATUS_CHARS), diagnostic: bounded(diagnostic) };
}

export function unrestricted(options) {
  return options.agent_access === "unrestricted";
}

export function openEventStream(baseUrl, username, password, onEvent, onError) {
  const ready = deferred();
  const url = new URL("/event", baseUrl);
  const request = httpRequest({
    method: "GET",
    hostname: url.hostname,
    port: url.port,
    path: url.pathname,
    headers: {
      Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
      Accept: "text/event-stream",
    },
  }, (response) => {
    if (response.statusCode < 200 || response.statusCode >= 300) {
      const error = new Error(`OpenCode event stream returned HTTP ${response.statusCode}.`);
      ready.reject(error);
      onError(error);
      response.resume();
      return;
    }
    ready.resolve();
    response.setEncoding("utf8");
    let buffer = "";
    response.on("data", (chunk) => {
      buffer += chunk;
      const records = buffer.split(/\r?\n\r?\n/);
      buffer = records.pop() ?? "";
      for (const record of records) {
        const data = record.split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        const event = parseJson(data);
        if (event) onEvent(event.payload ?? event);
      }
    });
    response.on("error", onError);
  });
  request.on("error", (error) => {
    ready.reject(error);
    onError(error);
  });
  request.end();
  return { ready: ready.promise, close: () => request.destroy() };
}

export function bounded(value, max = MAX_ERROR_CHARS) {
  return boundedText(value, max);
}

export function tomlString(value) {
  return JSON.stringify(String(value));
}

function runtimeFailed(runtime, error) {
  runtime.alive = false;
  for (const pending of runtime.pending?.values?.() ?? []) pending.reject(error);
  runtime.pending?.clear?.();
  runtime.activeTurn?.reject?.(error);
}
