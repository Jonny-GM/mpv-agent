#!/usr/bin/env node

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  const request = JSON.parse(input);
  process.stdout.write(JSON.stringify({
    type: "action_plan",
    message: `handled: ${request.request}`,
    actions: [
      {
        type: "show_osd",
        message: "fixture response",
      },
    ],
  }));
});
