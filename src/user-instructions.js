import { readFile } from "node:fs/promises";
import { join } from "node:path";

const MAX_INSTRUCTIONS_BYTES = 32 * 1024;

export async function readUserInstructions(context = {}) {
  const scriptOptions = Array.isArray(context.config_paths)
    ? context.config_paths.find((entry) => entry?.name === "script-opts")
    : undefined;
  if (typeof scriptOptions?.path !== "string" || !scriptOptions.path) {
    return "";
  }

  const path = join(scriptOptions.path, "mpv-agent", "instructions.md");
  let contents;
  try {
    contents = await readFile(path);
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw new Error(`Could not read mpv-agent instructions: ${error.message}`);
  }

  if (contents.byteLength > MAX_INSTRUCTIONS_BYTES) {
    throw new Error("mpv-agent instructions exceed the 32 KiB limit.");
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(contents).trim();
  } catch {
    throw new Error("mpv-agent instructions must be valid UTF-8.");
  }
}
