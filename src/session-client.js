import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";

export async function sendSessionRequest({ sessionFile, requestBody, timeoutMs = 30000 }) {
  const session = await readSessionWithRetry(sessionFile, timeoutMs);
  return postJson(`${session.base_url}/request`, session.token, requestBody, timeoutMs);
}

export async function cancelSessionRequest({ sessionFile, requestId, timeoutMs = 5000 }) {
  const session = await readSessionWithRetry(sessionFile, timeoutMs);
  return postJson(`${session.base_url}/request/cancel`, session.token, { request_id: requestId }, timeoutMs);
}

export async function fetchToolRequest({ sessionFile, requestId, timeoutMs = 1000 }) {
  const session = await readSessionWithRetry(sessionFile, timeoutMs + 1000);
  return postJson(`${session.base_url}/tool/next`, session.token, {
    request_id: requestId,
    timeout_ms: timeoutMs,
  }, timeoutMs + 1000);
}

export async function sendToolResult({ sessionFile, resultBody, timeoutMs = 5000 }) {
  const session = await readSessionWithRetry(sessionFile, timeoutMs);
  return postJson(`${session.base_url}/tool/result`, session.token, resultBody, timeoutMs);
}

export async function shutdownSession({ sessionFile, timeoutMs = 5000 }) {
  const session = await readSessionWithRetry(sessionFile, timeoutMs);
  return postJson(`${session.base_url}/shutdown`, session.token, {}, timeoutMs);
}

export async function warmSession({ sessionFile, requestBody, timeoutMs = 30000 }) {
  const session = await readSessionWithRetry(sessionFile, timeoutMs);
  return postJson(`${session.base_url}/warmup`, session.token, requestBody, timeoutMs);
}

export async function healthSession({ sessionFile, timeoutMs = 1000 }) {
  const session = await readSessionWithRetry(sessionFile, timeoutMs);
  return postJson(`${session.base_url}/health`, session.token, {}, timeoutMs);
}

async function readSessionWithRetry(sessionFile, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const session = JSON.parse(await readFile(sessionFile, "utf8"));
      if (session.base_url && session.token) return session;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Session helper did not become ready${lastError ? `: ${lastError.message}` : ""}`);
}

function postJson(url, token, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = JSON.stringify(body);
    const request = httpRequest({
      method: "POST",
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      },
      agent: false,
      timeout: timeoutMs,
    }, (response) => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { data += chunk; });
      response.on("end", () => {
        try {
          const responseBody = JSON.parse(data);
          if (response.statusCode < 200 || response.statusCode >= 300) {
            reject(new Error(responseBody.error ?? responseBody.message ?? `HTTP ${response.statusCode}`));
            return;
          }
          resolve(responseBody);
        } catch {
          reject(new Error("Session helper returned malformed JSON"));
        }
      });
    });
    request.on("timeout", () => request.destroy(new Error("Session helper request timed out")));
    request.on("error", reject);
    request.end(payload);
  });
}
