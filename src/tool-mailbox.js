import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function resetToolMailbox(dir) {
  await rm(join(dir, "requests"), { recursive: true, force: true });
  await rm(join(dir, "responses"), { recursive: true, force: true });
  await mkdir(join(dir, "requests"), { recursive: true });
  await mkdir(join(dir, "responses"), { recursive: true });
}

export async function sendToolRequest(dir, request, timeoutMs) {
  if (!dir) throw new Error("MPV_AGENT_TOOL_DIR is not set");
  const id = randomUUID();
  await writeAtomic(join(dir, "requests"), id, { id, ...request });
  return waitForResponse(join(dir, "responses", `${id}.json`), timeoutMs);
}

export async function writeToolResponse(dir, id, response) {
  await writeAtomic(join(dir, "responses"), id, response);
}

async function writeAtomic(directory, id, value) {
  await mkdir(directory, { recursive: true });
  const target = join(directory, `${id}.json`);
  const temporary = join(directory, `${id}.tmp`);
  await writeFile(temporary, `${JSON.stringify(value)}\n`);
  await rename(temporary, target);
}

async function waitForResponse(path, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`timed out waiting for mpv-agent tool response${lastError ? `: ${lastError.message}` : ""}`);
}
