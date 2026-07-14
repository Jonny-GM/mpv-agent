#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const tests = readdirSync("test")
  .filter((name) => name.endsWith(".test.js"))
  .sort()
  .map((name) => join("test", name));
const result = spawnSync(process.execPath, [
  "--test",
  "--test-concurrency=1",
  "--test-timeout=30000",
  ...tests,
], { stdio: "inherit" });

process.exitCode = result.status ?? 1;
