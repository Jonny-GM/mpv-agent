process.stdout.write(`${JSON.stringify({ type: "error", message: "local policy denied the tool" })}\n`);
process.stdout.write(`${JSON.stringify({ type: "turn.failed", error: { message: "local policy denied the tool" } })}\n`);
process.exitCode = 1;
