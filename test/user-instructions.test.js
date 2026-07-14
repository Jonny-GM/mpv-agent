import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readUserInstructions } from "../src/user-instructions.js";

test("reads the provider-agnostic instructions extension below script-opts", async () => {
  const root = await mkdtemp(join(tmpdir(), "mpv-agent-instructions-"));
  try {
    const directory = join(root, "mpv-agent");
    await mkdir(directory);
    await writeFile(join(directory, "instructions.md"), "  Prefer concise replies.\n", "utf8");

    const result = await readUserInstructions({
      config_paths: [{ name: "script-opts", path: root }],
    });
    assert.equal(result, "Prefer concise replies.");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an absent instructions extension is equivalent to no extra instructions", async () => {
  const root = await mkdtemp(join(tmpdir(), "mpv-agent-instructions-"));
  try {
    assert.equal(await readUserInstructions({
      config_paths: [{ name: "script-opts", path: root }],
    }), "");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects an oversized instructions extension", async () => {
  const root = await mkdtemp(join(tmpdir(), "mpv-agent-instructions-"));
  try {
    const directory = join(root, "mpv-agent");
    await mkdir(directory);
    await writeFile(join(directory, "instructions.md"), Buffer.alloc(32 * 1024 + 1, 65));
    await assert.rejects(
      () => readUserInstructions({ config_paths: [{ name: "script-opts", path: root }] }),
      /32 KiB/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
