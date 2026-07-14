#!/usr/bin/env node

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderWorkspace } from "../src/provider-workspace.js";
import { createProviderRuntime } from "../src/provider-runtime.js";

const root = await mkdtemp(join(tmpdir(), "mpv-agent-opencode-compat-"));
let runtime;
try {
  const workspace = await createProviderWorkspace(
    { context: { config_paths: [] } },
    10000,
    undefined,
    root,
    { agent_access: "restricted" },
    {},
  );
  runtime = await createProviderRuntime({
    adapter: "opencode",
    executable: process.env.OPENCODE ?? "opencode",
    baseArgs: [],
    options: { agent_access: "restricted" },
    workspace,
    finalOutputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { message: { type: "string" } },
      required: ["message"],
    },
  });
  await runtime.warm("thread");
  assert.ok(runtime.sessionId, "OpenCode did not create a session");
  process.stdout.write("OpenCode compatibility smoke passed: server health, authentication, config, and session creation worked.\n");
} finally {
  await runtime?.stop?.().catch(() => {});
  await rm(root, { recursive: true, force: true });
}
