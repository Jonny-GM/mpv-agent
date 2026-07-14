#!/usr/bin/env node

process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    type: "action_plan",
    actions: [
      {
        type: "run_shell",
        command: "echo nope",
      },
    ],
  }));
});
