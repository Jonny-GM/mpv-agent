import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { promptForAgent } from "./agent-prompt.js";
import { MAX_FINAL_MESSAGE_CHARS, MAX_STATUS_CHARS, positiveInteger } from "./protocol-limits.js";
import {
  createProviderWorkspace,
  resetProviderTransport,
  startToolPoller,
} from "./provider-workspace.js";
import { createProviderRuntime } from "./provider-runtime.js";

const FINAL_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: { message: { type: "string", maxLength: MAX_FINAL_MESSAGE_CHARS } },
  required: ["message"],
};

const DEFAULT_COMMANDS = {
  "codex-cli": "codex",
  "claude-code": "claude",
  opencode: "opencode",
};

export async function runBuiltinSessionAgent(
  request, options, adapter, runtime = {}, loadUserInstructions = async () => "",
) {
  const optionError = validateProviderOptions(options);
  if (optionError) return { ok: false, message: optionError };

  let agentSession;
  try {
    agentSession = await providerSession(runtime, adapter, options);
  } catch (error) {
    return { ok: false, message: error.message };
  }

  let userInstructions = "";
  if (!agentSession.instructionsSent) {
    try {
      userInstructions = await loadUserInstructions();
    } catch (error) {
      return { ok: false, message: error.message };
    }
  }

  const timeoutMs = positiveInteger(options.timeout_sec, 120) * 1000;
  const workspace = await createProviderWorkspace(
    request, timeoutMs, runtime.toolGateway, agentSession.workspaceDir, options, agentSession,
  );
  const poller = startToolPoller(workspace);
  try {
    const result = await runPersistentAgent(
      adapter, request, options, workspace, timeoutMs, agentSession, runtime.cancellation,
      userInstructions,
    );
    if (!result.ok) return result;
    const sessionId = result.sessionId
      ?? (adapter === "claude-code" ? agentSession.seedId : undefined);
    if (sessionId) {
      agentSession.id = sessionId;
      agentSession.started = true;
    }
    return {
      ok: true,
      actionPlan: { type: "action_plan", message: result.message, actions: [] },
    };
  } finally {
    poller.stop();
    await poller.done;
    await resetProviderTransport(workspace.dir);
  }
}

export async function warmBuiltinSessionAgent(
  options, adapter, runtime = {}, context = {}, mode = "runtime",
) {
  const optionError = validateProviderOptions(options);
  if (optionError) return { ok: false, message: optionError };
  try {
    const agentSession = await providerSession(runtime, adapter, options);
    const timeoutMs = positiveInteger(options.timeout_sec, 120) * 1000;
    const workspace = await createProviderWorkspace(
      { context }, timeoutMs, undefined, agentSession.workspaceDir, options, agentSession,
    );
    const provider = await ensurePersistentRuntime(adapter, options, workspace, agentSession);
    await provider.warm(mode);
    return {
      ok: true,
      adapter,
      mode,
      thread_ready: mode === "thread" && Boolean(provider.threadId ?? provider.sessionId),
    };
  } catch (error) {
    return { ok: false, message: `Provider warmup failed: ${error.message}` };
  }
}

export async function stopProviderRuntimes(runtime = {}) {
  if (!(runtime.providerSessions instanceof Map)) return;
  await Promise.all([...runtime.providerSessions.values()].map(async (state) => {
    await state.runtime?.stop?.().catch(() => {});
    state.runtime = undefined;
  }));
}

async function providerSession(runtime, adapter, options) {
  const sessions = runtime.providerSessions;
  const root = runtime.providerWorkspaceRoot;
  if (!(sessions instanceof Map) || typeof root !== "string" || !root) {
    throw new Error("Built-in providers require the persistent session helper runtime.");
  }
  const command = providerCommand(runtime, adapter);
  const signature = JSON.stringify({
    agent_access: options.agent_access ?? "restricted",
    command,
  });
  let state = sessions.get(adapter);
  if (!state || state.signature !== signature) {
    await state?.runtime?.stop?.().catch(() => {});
    state = {
      id: undefined,
      seedId: adapter === "claude-code" ? randomUUID() : undefined,
      started: false,
      signature,
      workspaceDir: join(root, `${adapter}-${randomUUID()}`),
      command,
      runtime: undefined,
      runtimePromise: undefined,
      instructionsSent: false,
    };
    sessions.set(adapter, state);
  }
  return state;
}

function providerCommand(runtime, adapter) {
  const override = runtime.providerCommands?.[adapter];
  if (override?.executable) {
    return {
      executable: override.executable,
      baseArgs: Array.isArray(override.args) ? [...override.args] : [],
    };
  }
  if (adapter === "opencode" && process.platform === "win32") {
    return { executable: windowsOpenCodeExecutable(), baseArgs: [] };
  }
  return { executable: DEFAULT_COMMANDS[adapter] ?? adapter, baseArgs: [] };
}

function windowsOpenCodeExecutable() {
  const pathValue = process.env.Path ?? process.env.PATH ?? "";
  for (const directory of pathValue.split(delimiter).filter(Boolean)) {
    const executable = join(directory, "node_modules", "opencode-ai", "bin", "opencode.exe");
    if (existsSync(executable)) return executable;
  }
  return "opencode";
}

async function ensurePersistentRuntime(adapter, options, workspace, agentSession) {
  if (agentSession.runtime?.alive) return agentSession.runtime;
  if (agentSession.runtimePromise) return agentSession.runtimePromise;
  agentSession.runtimePromise = createProviderRuntime({
    adapter,
    executable: agentSession.command.executable,
    baseArgs: agentSession.command.baseArgs,
    options,
    workspace,
    finalOutputSchema: FINAL_OUTPUT_SCHEMA,
  });
  try {
    agentSession.runtime = await agentSession.runtimePromise;
    return agentSession.runtime;
  } finally {
    agentSession.runtimePromise = undefined;
  }
}

async function runPersistentAgent(
  adapter, request, options, workspace, timeoutMs, agentSession, cancellation, userInstructions,
) {
  try {
    const provider = await ensurePersistentRuntime(adapter, options, workspace, agentSession);
    const wasStarted = agentSession.started;
    const includeStatic = !agentSession.instructionsSent;
    if (includeStatic) agentSession.instructionsSent = true;
    agentSession.started = true;
    agentSession.id = provider.threadId ?? provider.sessionId ?? agentSession.id;
    const providerPromise = provider.runTurn({
      prompt: promptForAgent(adapter, request, workspace, includeStatic, options, userInstructions),
      timeoutMs: cancellation ? timeoutMs + 5000 : timeoutMs,
      progress: (message) => workspace.toolGateway?.progress?.(String(message).slice(0, MAX_STATUS_CHARS)),
      approval: (value) => workspace.toolGateway?.requestApproval?.(value, timeoutMs)
        ?? Promise.resolve({ approved: false, reason: "Interactive approval is unavailable." }),
    });
    const removeCancel = cancellation?.onCancel?.(async () => {
      let preserveConversation = false;
      let cancelResult;
      try {
        cancelResult = await provider.cancel?.();
        preserveConversation = cancelResult?.conversationRestarted !== true
          && await settlesWithin(providerPromise, 2000);
      } catch {
        preserveConversation = false;
      }
      if (!preserveConversation) {
        await resetPersistentSession(adapter, agentSession);
        cancellation.markConversationRestarted();
      } else if (cancelResult?.turnStarted === false) {
        agentSession.started = wasStarted;
        if (includeStatic) agentSession.instructionsSent = false;
      }
    }) ?? (() => {});
    let result = await providerPromise;
    if (cancellation?.cancelled) {
      await cancellation.wait();
      result = { ok: false, cancelled: true, message: "Provider request cancelled." };
    }
    removeCancel();
    return result;
  } catch (error) {
    return { ok: false, message: `Provider agent failed: ${error.message}` };
  }
}

async function resetPersistentSession(adapter, agentSession) {
  await agentSession.runtime?.stop?.().catch(() => {});
  agentSession.runtime = undefined;
  agentSession.runtimePromise = undefined;
  agentSession.id = undefined;
  agentSession.started = false;
  agentSession.instructionsSent = false;
  if (adapter === "claude-code") agentSession.seedId = randomUUID();
}

async function settlesWithin(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(promise).then(() => true, () => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function validateProviderOptions(options) {
  const access = options.agent_access ?? "restricted";
  return new Set(["restricted", "unrestricted"]).has(access)
    ? ""
    : `agent_access must be 'restricted' or 'unrestricted', got '${access}'.`;
}
