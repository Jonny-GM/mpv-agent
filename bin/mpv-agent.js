#!/usr/bin/env node

import { runCli } from "../src/helper.js";

runCli(process.argv.slice(2), process.stdin, process.stdout, process.stderr)
  .catch((error) => {
    process.stderr.write(`mpv-agent: ${error.message}\n`);
    process.exitCode = 1;
  });
