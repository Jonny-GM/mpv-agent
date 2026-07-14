import { runSetupCommand } from "../src/installer.js";

const [command, ...args] = process.argv.slice(2);

runSetupCommand(command, args)
  .then((exitCode) => {
    process.exitCode = exitCode;
  })
  .catch((error) => {
    process.stderr.write(`mpv-agent setup: ${error.message}\n`);
    process.exitCode = 1;
  });
