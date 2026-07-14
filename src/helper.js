import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import {
  configurationError,
  effectiveBackendOptions,
  requestTimeoutMs,
  resolveBackend,
} from "./config.js";
import { runOpenAiResponsesAdapter } from "./openai-responses-adapter.js";
import { boundedText, positiveInteger } from "./protocol-limits.js";
import {
  cancelSessionRequest,
  fetchToolRequest,
  healthSession,
  sendSessionRequest,
  sendToolResult,
  shutdownSession,
  warmSession,
} from "./session-client.js";
import { serveSession } from "./session-server.js";
import { runBuiltinSessionAgent, warmBuiltinSessionAgent } from "./builtin-session-agent.js";
import { readUserInstructions } from "./user-instructions.js";

const BACKEND_NONE_MESSAGE = "mpv-agent backend is not configured.";

export async function runCli(args, stdin, stdout, stderr, runtime = {}) {
  const sessionFile = optionValue(args, "--session-file");
  if (args.includes("--serve")) {
    await serveSession({
      sessionFile,
      parentPid: positiveInteger(optionValue(args, "--parent-pid"), process.ppid),
      providerCommands: runtime.providerCommands,
    });
    return;
  }

  if (args.includes("--shutdown")) {
    const response = await shutdownSession({ sessionFile });
    stdout.write(`${JSON.stringify(response)}\n`);
    return;
  }

  if (args.includes("--cancel")) {
    const response = await cancelSessionRequest({
      sessionFile,
      requestId: optionValue(args, "--request-id"),
      timeoutMs: positiveInteger(optionValue(args, "--timeout-ms"), 5000),
    });
    stdout.write(`${JSON.stringify(response)}\n`);
    return;
  }

  if (args.includes("--health")) {
    const response = await healthSession({
      sessionFile,
      timeoutMs: positiveInteger(optionValue(args, "--timeout-ms"), 1000),
    });
    stdout.write(`${JSON.stringify(response)}\n`);
    return;
  }

  if (args.includes("--warmup")) {
    const requestFile = optionValue(args, "--request-file");
    const input = requestFile ? await readFile(requestFile, "utf8") : await readAll(stdin);
    const request = parseJson(input);
    const response = await warmSession({
      sessionFile,
      requestBody: request,
      timeoutMs: requestTimeoutMs(request.options),
    });
    stdout.write(`${JSON.stringify(response)}\n`);
    return;
  }

  if (args.includes("--tool-next")) {
    const response = await fetchToolRequest({
      sessionFile,
      requestId: optionValue(args, "--request-id"),
      timeoutMs: positiveInteger(optionValue(args, "--timeout-ms"), 1000),
    });
    stdout.write(`${JSON.stringify(response)}\n`);
    return;
  }

  const requestFile = optionValue(args, "--request-file");
  const input = requestFile ? await readFile(requestFile, "utf8") : await readAll(stdin);
  const request = parseJson(input);

  if (args.includes("--tool-result")) {
    const response = await sendToolResult({
      sessionFile,
      resultBody: request,
      timeoutMs: requestTimeoutMs(request.options),
    });
    stdout.write(`${JSON.stringify(response)}\n`);
    return;
  }

  const response = args.includes("--client")
    ? await sendSessionRequest({
      sessionFile,
      requestBody: request,
      timeoutMs: requestTimeoutMs(request.options) + 5000,
    })
    : await handleRequest(request);
  stdout.write(`${JSON.stringify(response)}\n`);
  if (response.diagnostic) {
    stderr.write(`${response.diagnostic}\n`);
  }
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  if (index < 0) {
    return "";
  }
  return args[index + 1] ?? "";
}

export async function handleRequest(request, runtime = {}) {
  validateRequest(request);

  const configuredOptions = request.options ?? {};
  const backend = resolveBackend(configuredOptions);
  const options = effectiveBackendOptions(configuredOptions);
  const configError = configurationError(configuredOptions);
  if (configError) {
    return actionPlan(request, configError, []);
  }
  if (backend.adapter === "none") {
    return actionPlan(request, BACKEND_NONE_MESSAGE, []);
  }
  let userInstructions = "";
  if (backend.adapter === "openai-responses") {
    try {
      userInstructions = await readUserInstructions(request.context);
    } catch (error) {
      return actionPlan(request, error.message, []);
    }
  }

  if (backend.family === "mpv-action-proposer" && backend.adapter === "action-plan-command") {
    return runCommandBackend(request, options, runtime.cancellation);
  }

  if (backend.family === "mpv-action-proposer" && backend.adapter === "openai-responses") {
    const result = await runOpenAiResponsesAdapter(
      request, options, globalThis.fetch, runtime.cancellation, userInstructions,
    );
    if (!result.ok) {
      return actionPlan(request, result.message, [], result.diagnostic);
    }
    return normalizeBackendResponse(request, result.actionPlan);
  }

  if (backend.family === "mpv-session-agent" && isBuiltinProviderAdapter(backend.adapter)) {
    const result = await runBuiltinSessionAgent(
      request,
      options,
      backend.adapter,
      runtime,
      () => readUserInstructions(request.context),
    );
    if (!result.ok) {
      return actionPlan(request, result.message, [], result.diagnostic);
    }
    return normalizeBackendResponse(request, result.actionPlan);
  }

  if (backend.family === "mpv-session-agent") {
    return actionPlan(request, `Unsupported session-agent adapter '${backend.adapter}'.`, []);
  }

  return actionPlan(request, `Unsupported backend '${backend.family}/${backend.adapter}'.`, []);
}

export async function handleWarmup(request, runtime = {}) {
  if (request?.type !== "warmup_request") {
    return { ok: false, message: "request.type must be 'warmup_request'" };
  }
  const configuredOptions = request.options ?? {};
  const backend = resolveBackend(configuredOptions);
  const options = effectiveBackendOptions(configuredOptions);
  const configError = configurationError(configuredOptions);
  if (configError) return { ok: false, message: configError };
  if (backend.family !== "mpv-session-agent" || !isBuiltinProviderAdapter(backend.adapter)) {
    return { ok: false, message: "Agent warmup requires a built-in provider backend." };
  }
  return warmBuiltinSessionAgent(options, backend.adapter, runtime, request.context ?? {}, "thread");
}

function isBuiltinProviderAdapter(adapter) {
  return adapter === "codex-cli" || adapter === "claude-code" || adapter === "opencode";
}

function validateRequest(request) {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new Error("request must be a JSON object");
  }
  if (request.type !== "user_request") {
    throw new Error("request.type must be 'user_request'");
  }
  if (typeof request.request_id !== "string" || request.request_id.length === 0) {
    throw new Error("request.request_id must be a non-empty string");
  }
  if (typeof request.prompt !== "string") {
    throw new Error("request.prompt must be a string");
  }
  if (!Array.isArray(request.allowed_actions)) {
    throw new Error("request.allowed_actions must be an array");
  }
  if (request.context !== undefined
      && (!request.context || typeof request.context !== "object" || Array.isArray(request.context))) {
    throw new Error("request.context must be an object when present");
  }
  for (const reserved of ["options", "session", "session_id"]) {
    if (Object.hasOwn(request.context ?? {}, reserved)) {
      throw new Error(`request.context.${reserved} is reserved for internal routing`);
    }
  }
  if (request.options !== undefined
      && (!request.options || typeof request.options !== "object" || Array.isArray(request.options))) {
    throw new Error("request.options must be an object when present");
  }
}

async function runCommandBackend(request, options, cancellation) {
  const command = options.custom_command ?? "";
  if (typeof command !== "string" || command.trim() === "") {
    return actionPlan(request, "custom_command is required for this backend.", []);
  }

  const backendRequest = {
    request: request.prompt,
    context: request.context ?? {},
    allowed_actions: request.allowed_actions,
    response_format: "action_plan",
  };

  const timeoutMs = positiveInteger(options.timeout_sec, 30) * 1000;
  const result = await runShellCommand(command, JSON.stringify(backendRequest), timeoutMs, cancellation);

  if (!result.ok) {
    return actionPlan(request, result.message, [], result.diagnostic);
  }

  let backendResponse;
  try {
    backendResponse = JSON.parse(result.stdout);
  } catch {
    return actionPlan(request, "Backend returned malformed JSON.", [], trimDiagnostic(result.stdout || result.stderr));
  }

  return normalizeBackendResponse(request, backendResponse);
}

function normalizeBackendResponse(request, backendResponse) {
  if (!backendResponse || typeof backendResponse !== "object" || Array.isArray(backendResponse)) {
    return actionPlan(request, "Backend response must be a JSON object.", []);
  }

  if (backendResponse.type !== "action_plan") {
    return actionPlan(request, "Backend response type must be 'action_plan'.", []);
  }

  if (backendResponse.message !== undefined && typeof backendResponse.message !== "string") {
    return actionPlan(request, "Backend response message must be a string when present.", []);
  }
  if (!Array.isArray(backendResponse.actions)) {
    return actionPlan(request, "Backend response actions must be an array.", []);
  }

  const message = backendResponse.message ?? "";
  const actions = backendResponse.actions;
  const disallowed = actions.find((action) => !request.allowed_actions.includes(action?.type));

  if (disallowed) {
    return actionPlan(request, `Backend proposed disallowed action '${disallowed.type}'.`, []);
  }

  return {
    type: "action_plan",
    request_id: request.request_id,
    message,
    actions,
  };
}

function actionPlan(request, message, actions, diagnostic) {
  const response = {
    type: "action_plan",
    request_id: request.request_id,
    message,
    actions,
    error: true,
  };
  if (diagnostic) {
    response.diagnostic = diagnostic;
  }
  return response;
}

function runShellCommand(command, stdinData, timeoutMs, cancellation) {
  return new Promise((resolve) => {
    const child = spawn(command, {
      shell: true,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let removeCancel = () => {};

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      removeCancel();
      child.kill();
      resolve(result);
    };

    const timeout = setTimeout(() => {
      finish({
        ok: false,
        message: "Backend request timed out.",
        diagnostic: trimDiagnostic(stderr || stdout),
      });
    }, timeoutMs);

    removeCancel = cancellation?.onCancel?.(() => {
      finish({ ok: false, message: "Backend request cancelled.", cancelled: true });
    }) ?? removeCancel;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      finish({ ok: false, message: `Backend failed: ${error.message}` });
    });

    child.on("close", (code) => {
      if (settled) {
        return;
      }
      if (code !== 0) {
        finish({
          ok: false,
          message: `Backend exited with status ${code}.`,
          diagnostic: trimDiagnostic(stderr || stdout),
        });
        return;
      }

      finish({ ok: true, stdout: stdout.trim(), stderr });
    });

    child.stdin.end(stdinData);
  });
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    let data = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      data += chunk;
    });
    stream.on("error", reject);
    stream.on("end", () => resolve(data));
  });
}

function parseJson(input) {
  try {
    return JSON.parse(input);
  } catch {
    throw new Error("stdin must contain a JSON request");
  }
}

function trimDiagnostic(value) {
  if (!value) {
    return "";
  }
  return boundedText(value);
}
