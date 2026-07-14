#!/usr/bin/env node

import { existsSync, writeFileSync } from "node:fs";

const marker = process.env.MPV_AGENT_FAIL_TOOL_POLL_ONCE;
if (marker && process.argv.includes("--tool-next") && !existsSync(marker)) {
  writeFileSync(marker, "failed once\n");
  process.stderr.write("simulated tool poll helper failure\n");
  process.exitCode = 1;
} else {
  await import("./helper-cli.js");
}
