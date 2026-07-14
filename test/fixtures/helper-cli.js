#!/usr/bin/env node

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../../src/helper.js";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "provider-agent.js");
const providerCommands = Object.fromEntries([
  "codex-cli",
  "claude-code",
  "opencode",
].map((adapter) => [adapter, {
  executable: process.execPath,
  args: [fixture],
}]));

runCli(process.argv.slice(2), process.stdin, process.stdout, process.stderr, { providerCommands })
  .catch((error) => {
    process.stderr.write(`${error.stack ?? error.message}\n`);
    process.exitCode = 1;
  });
