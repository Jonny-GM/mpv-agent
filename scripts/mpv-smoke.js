#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const isWindows = process.platform === "win32";

async function main() {
  const askAccessSmoke = process.argv.includes("--ask-access");
  const toggleKey = askAccessSmoke ? "Ctrl+x" : "Ctrl+a";
  const mpvPath = process.env.MPV ?? (isWindows ? "mpv.com" : "mpv");
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-smoke-"));
  let mpv;
  let client;
  let shuttingDown = false;

  try {
    const helperScript = join(repoRoot, "test", "fixtures", "flaky-helper-cli.js");
    const failedPollMarker = join(tempDir, "failed-tool-poll-once");
    await writeMpvConfig(
      tempDir, process.execPath, helperScript, askAccessSmoke ? "ask" : "guarded", askAccessSmoke,
    );
    const logPath = join(tempDir, "mpv.log");

    const ipcPath = ipcServerPath();
    mpv = spawn(mpvPath, [
      `--config-dir=${tempDir}`,
      `--script=${join(repoRoot, "mpv-agent.lua")}`,
      `--input-ipc-server=${ipcPath}`,
      "--force-window=no",
      "--vo=null",
      "--ao=null",
      `--log-file=${logPath}`,
      "--msg-level=all=warn,mpv-agent=debug",
      "av://lavfi:testsrc=duration=30:size=64x64:rate=1",
    ], {
      env: { ...process.env, MPV_AGENT_FAIL_TOOL_POLL_ONCE: failedPollMarker },
      stdio: ["ignore", "ignore", "ignore"],
      windowsHide: true,
    });

    const logs = () => readFile(logPath, "utf8").catch(() => "");
    mpv.stderrText = logs;
    mpv.stdoutText = async () => "";

    mpv.on("exit", (code, signal) => {
      if (shuttingDown) {
        return;
      }
      if (code !== null && code !== 0) {
        process.stderr.write(`mpv exited early with status ${code}\n`);
      }
      if (signal) {
        process.stderr.write(`mpv exited early with signal ${signal}\n`);
      }
    });

    client = await connectWithRetry(ipcPath, 5000);
    const ipc = createIpcClient(client);

    await waitFor(async () => (await logs()).includes("agent warmup completed"),
      10000, "provider runtime/thread warmup to complete without a model turn");

    await ipc.command(["keypress", toggleKey]);
    await waitFor(async () => (await logs()).includes("opening prompt"),
      5000, `${toggleKey} to invoke the mpv-agent prompt binding`);
    await waitFor(async () => await ipc.command(["get_property", "user-data/mpv-agent/gui-open"]) === true,
      5000, "chat panel to publish its open state");
    await ipc.command(["set_property", "user-data/osc/margins", { l: 0, r: 0, t: 0, b: 0.12 }]);
    await sleep(100);

    if (askAccessSmoke) {
      await ipc.command(["script-message", "mpv-agent-ask", "secondary position"]);
      await waitFor(async () => (await logs()).includes("waiting for mpv control approval"),
        10000, "action proposer mutation to pause for mpv approval");
      assert.notEqual(await ipc.command(["get_property", "secondary-sub-pos"]), 12,
        "the proposed mutation must not execute before approval");
      await ipc.command(["keypress", "ESC"]);
      await sleep(100);
      assert.equal(await ipc.command(["get_property", "user-data/mpv-agent/gui-open"]), true,
        "Escape must leave the approval visible");
      assert.notEqual((await logs()).includes("approval denied"), true,
        "Escape must not deny an approval");
      await ipc.command(["keypress", toggleKey]);
      await waitFor(async () => await ipc.command(["get_property", "user-data/mpv-agent/gui-open"]) === false,
        5000, `${toggleKey} to hide a pending approval`);
      assert.notEqual((await logs()).includes("approval denied"), true,
        "hiding the panel must preserve a pending approval");
      await ipc.command(["keypress", toggleKey]);
      await waitFor(async () => await ipc.command(["get_property", "user-data/mpv-agent/gui-open"]) === true,
        5000, `${toggleKey} to restore a pending approval`);
      await ipc.command(["keypress", "ENTER"]);
      await waitFor(async () => (await logs()).includes("approval denied"),
        5000, "Enter to activate the default Deny selection");
      assert.notEqual(await ipc.command(["get_property", "secondary-sub-pos"]), 12,
        "the denied mutation must not execute");
      await waitFor(async () => countOccurrences(await logs(), " completed after ") >= 1,
        10000, "denied action-proposer request to finish");

      await ipc.command(["script-message", "mpv-agent-ask", "secondary position"]);
      await waitFor(async () => countOccurrences(await logs(), "waiting for mpv control approval") >= 2,
        10000, "a second approval to open for keyboard selection");
      await ipc.command(["keypress", "LEFT"]);
      await ipc.command(["keypress", "Ctrl+y"]);
      await waitFor(async () => await ipc.command(["get_property", "secondary-sub-pos"]) === 12,
        10000, "approved action proposer mutation to execute");
      await waitFor(async () => (await logs()).includes("approval approved once"),
        5000, "the local mpv approval to resolve");
      shuttingDown = true;
      await ipc.command(["quit"]);
      client.end();
      await waitForExit(mpv, 5000);
      await assertSessionFileRemoved(await logs());
      process.stdout.write("mpv ask-access smoke passed: custom toggle/approval shortcuts and the default Deny selection controlled action-proposer mutations.\n");
      return;
    }

    const longDraft = `${"wrap this long composer prompt inside the panel ".repeat(18)}\nUnicode stays intact: שלום 😀`;
    await ipc.command(["set_property", "clipboard/text", longDraft]);
    await sleep(100);
    await ipc.command(["keypress", "Ctrl+v"]);
    await ipc.command(["keypress", "Ctrl+c"]);
    await waitFor(async () => {
      await ipc.command(["update-clipboard", "text", 100]);
      return await ipc.command(["get_property", "clipboard/text"]) === longDraft;
    }, 5000, "long multiline composer draft to survive native paste and copy");
    await ipc.command(["keypress", "Ctrl+u"]);

    await ipc.command(["set_property", "clipboard/text", "pause"]);
    await sleep(100);
    await ipc.command(["keypress", "Ctrl+v"]);
    await ipc.command(["keypress", "ENTER"]);

    await waitFor(async () => {
      const value = await ipc.command(["get_property", "pause"]);
      return value === true;
    }, 10000, "pause property to become true");
    await waitFor(async () => countOccurrences(await logs(), "executing validated plan") >= 1,
      10000, "first provider request to complete");
    await ipc.command(["keypress", "Ctrl+Shift+c"]);
    await waitFor(async () => {
      await ipc.command(["update-clipboard", "text", 100]);
      const value = await ipc.command(["get_property", "clipboard/text"]);
      return typeof value === "string"
        && value.includes("You: pause")
        && value.includes("Error: Agent tool channel was interrupted and is retrying.")
        && value.includes("System: Agent tool channel recovered.")
        && value.includes("Action: ✓ set pause = true");
    }, 5000, "GUI transcript to be copied through mpv's native clipboard");
    await ipc.command(["keypress", "Ctrl+a"]);
    await waitFor(async () => await ipc.command(["get_property", "user-data/mpv-agent/gui-open"]) === false,
      5000, "Ctrl+A to hide the chat panel");
    await ipc.command(["keypress", "Ctrl+a"]);
    await waitFor(async () => await ipc.command(["get_property", "user-data/mpv-agent/gui-open"]) === true,
      5000, "reopened chat panel to retain the session transcript");
    await killSessionHelper(await logs());

    await ipc.command(["script-message", "mpv-agent-ask", "resume"]);
    await waitFor(async () => {
      const value = await ipc.command(["get_property", "pause"]);
      return value === false;
    }, 10000, "pause property to become false");
    await waitFor(async () => countOccurrences(await logs(), "executing validated plan") >= 2,
      10000, "request after helper restart to complete");
    await ipc.command(["keypress", "Ctrl+Shift+c"]);
    await waitFor(async () => {
      await ipc.command(["update-clipboard", "text", 100]);
      const value = await ipc.command(["get_property", "clipboard/text"]);
      return typeof value === "string" && value.includes("Agent runtime restarted");
    }, 5000, "helper restart boundary to appear in the retained GUI transcript");

    await ipc.command(["script-message", "mpv-agent-ask", "slow pause"]);
    await waitFor(async () => (await logs()).includes("received prompt: slow pause"),
      5000, "slow request to become active before editing the next draft");
    await ipc.command(["set_property", "clipboard/text", "future draft"]);
    await sleep(100);
    await ipc.command(["keypress", "Ctrl+v"]);
    await ipc.command(["keypress", "ENTER"]);
    await sleep(100);
    await ipc.command(["keypress", "Ctrl+c"]);
    await waitFor(async () => {
      await ipc.command(["update-clipboard", "text", 100]);
      return await ipc.command(["get_property", "clipboard/text"]) === "future draft";
    }, 5000, "busy submission to preserve the next draft without queueing it");
    await ipc.command(["script-message", "mpv-agent-ask", "resume"]);
    await waitFor(async () => (await logs()).includes("rejected prompt while request"),
      5000, "overlapping prompt to be rejected");
    await waitFor(async () => {
      const value = await ipc.command(["get_property", "pause"]);
      return value === true;
    }, 10000, "the active request to finish without an overlapping mutation");
    await waitFor(async () => countOccurrences(await logs(), "executing validated plan") >= 3,
      10000, "single active provider request to complete");

    await ipc.command(["script-message", "mpv-agent-ask", "resume"]);
    await waitFor(async () => {
      const value = await ipc.command(["get_property", "pause"]);
      return value === false;
    }, 10000, "pause property to become false after the busy test");
    await waitFor(async () => countOccurrences(await logs(), "executing validated plan") >= 4,
      10000, "post-busy request to complete");

    const cancelStartedAt = Date.now();
    await ipc.command(["script-message", "mpv-agent-ask", "slow cancel"]);
    await waitFor(async () => (await logs()).includes("received prompt: slow cancel"),
      5000, "cancellable provider turn to become active");
    await sleep(150);
    await ipc.command(["keypress", "Ctrl+s"]);
    await waitFor(async () => (await logs()).includes("cancellation requested"),
      5000, "GUI cancellation request to reach the helper");
    await waitFor(async () => (await logs()).includes("ended by user"),
      5000, "provider turn to reach a terminal cancelled result");
    assert.ok(Date.now() - cancelStartedAt < 5000, "cancellation must settle before fixture inference completes");
    await ipc.command(["keypress", "Ctrl+Shift+c"]);
    await waitFor(async () => {
      await ipc.command(["update-clipboard", "text", 100]);
      const value = await ipc.command(["get_property", "clipboard/text"]);
      return typeof value === "string" && value.includes("Request cancelled.");
    }, 5000, "cancelled terminal result to appear in the GUI transcript");

    await ipc.command(["script-message", "mpv-agent-ask", "invalid command"]);
    await waitFor(async () => countOccurrences(await logs(), "executing validated plan") >= 5,
      10000, "invalid live command request to complete safely");
    assert.equal(await ipc.command(["get_property", "pause"]), false,
      "invalid cycle direction must not change pause");

    await ipc.command(["script-message", "mpv-agent-ask", "secondary position"]);
    await waitFor(async () => await ipc.command(["get_property", "secondary-sub-pos"]) === 12,
      10000, "a general non-denylisted mpv property to be accepted in guarded mode");
    await waitFor(async () => countOccurrences(await logs(), "executing validated plan") >= 6,
      10000, "general property request to complete");

    await ipc.command(["script-message", "mpv-agent-ask", "guarded escalation"]);
    await waitFor(async () => (await logs()).includes("command is blocked by mpv_access=guarded"),
      10000, "a guarded external-effect command to be rejected");
    await waitFor(async () => countOccurrences(await logs(), "executing validated plan") >= 7,
      10000, "guarded command request to complete safely");

    await ipc.command(["script-message", "mpv-agent-ask", "add subtitle"]);
    await waitFor(async () => {
      const tracks = await ipc.command(["get_property", "track-list"]);
      return Array.isArray(tracks) && tracks.some((track) => track.type === "sub" && track.title === "Fixture subtitle");
    }, 10000, "a generated local subtitle file to be loaded through validated sub-add");
    await waitFor(async () => countOccurrences(await logs(), "executing validated plan") >= 8,
      10000, "validated sub-add request to complete");

    await ipc.command(["script-message", "mpv-agent-ask", "permission approval"]);
    await waitFor(async () => (await logs()).includes("waiting for codex command approval"),
      5000, "provider approval to reach the in-window GUI");
    await ipc.command(["keypress", "Ctrl+ENTER"]);
    await waitFor(async () => (await logs()).includes("approval approved once"),
      5000, "Approve once to return to the blocked provider turn");
    await waitFor(async () => countOccurrences(await logs(), "executing validated plan") >= 9,
      10000, "approved provider turn to complete");
    await ipc.command(["keypress", "Ctrl+Shift+c"]);
    await waitFor(async () => {
      await ipc.command(["update-clipboard", "text", 100]);
      const value = await ipc.command(["get_property", "clipboard/text"]);
      return typeof value === "string" && value.includes("Approval: Codex wants to run a command")
        && value.includes("Approved once.");
    }, 5000, "resolved approval to appear in copied transcript");

    await ipc.command(["script-message", "mpv-agent-ask", "double mutation"]);
    await waitFor(async () => {
      const value = await ipc.command(["get_property", "pause"]);
      return value === true;
    }, 10000, "the first mutation to execute and the over-limit mutation to be rejected");
    await waitFor(async () => countOccurrences(await logs(), "executing validated plan") >= 10,
      10000, "action-limit provider request to complete");

    shuttingDown = true;
    await ipc.command(["quit"]);
    client.end();
    await waitForExit(mpv, 5000);
    await assertSessionFileRemoved(await logs());

    process.stdout.write("mpv smoke passed: bounded multiline composer input, GUI state, clipboard paste/copy, transcript and busy-draft retention, Stop cancellation, warmup, helper restart, persistent runtime, live mutations, interactive approve-once, validated sub-add, single-request policy, and max_actions all worked.\n");
  } catch (error) {
    process.stderr.write(`${error.stack ?? error.message}\n`);
    if (mpv) {
      process.stderr.write(`mpv stderr:\n${await mpv.stderrText?.() ?? ""}\n`);
      process.stderr.write(`mpv stdout:\n${await mpv.stdoutText?.() ?? ""}\n`);
    }
    process.exitCode = 1;
  } finally {
    client?.destroy();
    if (mpv && mpv.exitCode === null) {
      shuttingDown = true;
      mpv.kill();
    }
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function writeMpvConfig(tempDir, helperPath, helperScript, mpvAccess, customShortcuts = false) {
  const optsDir = join(tempDir, "script-opts");
  await mkdir(optsDir, { recursive: true });
  const lines = [
    "backend=codex",
    "agent_access=restricted",
    `mpv_access=${mpvAccess}`,
    "timeout_sec=5",
    "max_actions=1",
  ];
  if (customShortcuts) {
    lines.push("key_toggle=Ctrl+x", "key_approve=Ctrl+y");
  }
  lines.push("");
  await writeFile(join(optsDir, "mpv-agent.conf"), lines.join("\n"));
  await writeFile(join(optsDir, "mpv-agent.install.json"), JSON.stringify({
    schema_version: 1,
    node_path: helperPath,
    cli_path: helperScript,
    package_version: "smoke",
  }));
}

function ipcServerPath() {
  const unique = `mpv-agent-${process.pid}-${Date.now()}`;
  if (isWindows) {
    return `\\\\.\\pipe\\${unique}`;
  }
  return join(tmpdir(), `${unique}.sock`);
}

function createIpcClient(socket) {
  let nextRequestId = 1;
  let buffer = "";
  const pending = new Map();

  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) {
        continue;
      }
      const message = JSON.parse(line);
      if (!message.request_id || !pending.has(message.request_id)) {
        continue;
      }
      const { resolve: resolvePending, reject } = pending.get(message.request_id);
      pending.delete(message.request_id);
      if (message.error && message.error !== "success") {
        reject(new Error(`mpv IPC error: ${message.error}`));
      } else {
        resolvePending(message.data);
      }
    }
  });

  socket.on("error", (error) => {
    for (const { reject } of pending.values()) {
      reject(error);
    }
    pending.clear();
  });

  return {
    command(command, timeoutMs = 5000) {
      const requestId = nextRequestId++;
      const payload = { command, request_id: requestId };
      return new Promise((resolvePending, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error(`Timed out waiting for mpv IPC command reply: ${JSON.stringify(command)}`));
        }, timeoutMs);
        pending.set(requestId, {
          resolve: (value) => {
            clearTimeout(timer);
            resolvePending(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        socket.write(`${JSON.stringify(payload)}\n`);
      });
    },
  };
}

function connectWithRetry(path, timeoutMs) {
  const deadline = Date.now() + timeoutMs;

  return new Promise((resolveConnection, rejectConnection) => {
    const attempt = () => {
      const socket = net.createConnection(path);
      let settled = false;

      socket.once("connect", () => {
        settled = true;
        resolveConnection(socket);
      });
      socket.once("error", (error) => {
        socket.destroy();
        if (settled) {
          return;
        }
        if (Date.now() >= deadline) {
          rejectConnection(error);
          return;
        }
        setTimeout(attempt, 100);
      });
    };

    attempt();
  });
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError;

  while (Date.now() < deadline) {
    try {
      if (await predicate()) {
        return;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }

  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveExit();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

function countOccurrences(value, needle) {
  return value.split(needle).length - 1;
}

async function assertSessionFileRemoved(log) {
  const sessionFile = sessionFileFromLog(log);
  try {
    await access(sessionFile);
  } catch (error) {
    if (error.code === "ENOENT") {
      return;
    }
    throw error;
  }
  throw new Error(`Helper session file still exists after mpv exit: ${sessionFile}`);
}

async function killSessionHelper(log) {
  const sessionFile = sessionFileFromLog(log);
  const session = JSON.parse(await readFile(sessionFile, "utf8"));
  process.kill(session.pid);
  await waitFor(() => !processExists(session.pid), 5000, "test helper process to exit");
}

function sessionFileFromLog(log) {
  const matches = [...log.matchAll(/--session-file ([^\s]+) --request-file/g)];
  if (matches.length === 0) {
    throw new Error("Could not identify the helper session file in the mpv log");
  }
  return matches.at(-1)[1];
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function quoteOption(value) {
  return `"${String(value).replaceAll('"', '\\"')}"`;
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

main();
