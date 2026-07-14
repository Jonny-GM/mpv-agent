import { ClaudeStreamRuntime } from "./providers/claude-runtime.js";
import { CodexAppServerRuntime } from "./providers/codex-runtime.js";
import { OpenCodeServerRuntime } from "./providers/opencode-runtime.js";

const RUNTIMES = Object.freeze({
  "codex-cli": CodexAppServerRuntime,
  "claude-code": ClaudeStreamRuntime,
  opencode: OpenCodeServerRuntime,
});

export async function createProviderRuntime({
  adapter,
  executable,
  baseArgs,
  options,
  workspace,
  finalOutputSchema,
}) {
  const Runtime = RUNTIMES[adapter];
  if (!Runtime) throw new Error(`Unsupported provider runtime adapter '${adapter}'.`);
  const runtime = new Runtime({ executable, baseArgs, options, workspace, finalOutputSchema });
  await runtime.start();
  return runtime;
}
