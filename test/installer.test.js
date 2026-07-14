import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  diagnoseIntegration,
  discoverConfigDir,
  installIntegration,
  mergeConfig,
  parseConfig,
  parseMpvVersion,
} from "../src/installer.js";

async function fixtureRoot(tempDir, lua = "-- fixture mpv-agent\n") {
  const root = join(tempDir, "package");
  await mkdir(join(root, "bin"), { recursive: true });
  await mkdir(join(root, "script-opts"), { recursive: true });
  await writeFile(join(root, "mpv-agent.lua"), lua);
  await writeFile(join(root, "bin", "mpv-agent.js"), "// fixture helper\n");
  await writeFile(join(root, "package.json"), JSON.stringify({ version: "0.1.0" }));
  await writeFile(join(root, "script-opts", "mpv-agent.conf"), "# backend=none\n# agent_access=restricted\n# mpv_access=guarded\n");
  return root;
}

test("config discovery recognizes an mpv child beside a launcher", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-discovery-test-"));
  try {
    const childConfig = join(tempDir, "mpv");
    await mkdir(join(childConfig, "scripts"), { recursive: true });
    assert.equal(await discoverConfigDir({
      env: {},
      platform: "win32",
      mpvExecutable: join(tempDir, "mpv.com"),
    }), resolve(childConfig));
    assert.equal(await discoverConfigDir({
      explicit: join(tempDir, "explicit"), env: {}, platform: "win32",
    }), resolve(tempDir, "explicit"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("install preserves configuration, backs up replaced files, and is idempotent", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-install-test-"));
  try {
    const sourceRoot = await fixtureRoot(tempDir);
    const configDir = join(tempDir, "config");
    const scriptPath = join(configDir, "scripts", "mpv-agent.lua");
    const configPath = join(configDir, "script-opts", "mpv-agent.conf");
    await mkdir(dirname(scriptPath), { recursive: true });
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(scriptPath, "-- previous script\n");
    await writeFile(configPath, "# keep this comment\nbackend=codex\nagent_access=restricted\n");
    const now = new Date("2026-07-11T10:20:30.000Z");

    const installed = await installIntegration({
      configDir, sourceRoot, nodePath: process.execPath, now,
    });
    assert.equal(installed.backend, "codex");
    assert.equal(installed.keyToggle, "Ctrl+a");
    assert.ok(installed.backupDir);
    const config = await readFile(configPath, "utf8");
    assert.match(config, /# keep this comment/);
    assert.equal(parseConfig(config).agent_access, "restricted");
    assert.equal(parseConfig(config).mpv_access, "guarded");
    assert.equal(await readFile(join(installed.backupDir, "scripts", "mpv-agent.lua"), "utf8"), "-- previous script\n");
    assert.match(await readFile(join(configDir, "script-opts", "mpv-agent.install.json"), "utf8"), /"schema_version": 1/);

    const repeated = await installIntegration({
      configDir, sourceRoot, nodePath: process.execPath, now: new Date("2026-07-11T10:21:00.000Z"),
    });
    assert.equal(repeated.backupDir, undefined);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("new install selects no backend and validates access policy before writing", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-install-policy-test-"));
  try {
    const sourceRoot = await fixtureRoot(tempDir);
    const configDir = join(tempDir, "config");
    await assert.rejects(() => installIntegration({
      configDir,
      sourceRoot,
      agentAccess: "unrestricted",
    }), /agent_access=unrestricted is only valid/);
    await assert.rejects(() => readFile(join(configDir, "scripts", "mpv-agent.lua")), /ENOENT/);
    const installed = await installIntegration({ configDir, sourceRoot });
    assert.equal(installed.backend, "none");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("doctor validates a complete restricted provider installation without a model turn", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mpv-agent-doctor-test-"));
  try {
    const sourceRoot = await fixtureRoot(tempDir);
    const configDir = join(tempDir, "config");
    const providerDir = join(tempDir, "bin");
    const providerName = process.platform === "win32" ? "codex.EXE" : "codex";
    await mkdir(providerDir, { recursive: true });
    await writeFile(join(providerDir, providerName), "fixture");
    await mkdir(join(configDir, "script-opts"), { recursive: true });
    await writeFile(join(configDir, "script-opts", "mpv-agent.conf"), "backend=codex\n");
    await installIntegration({ configDir, sourceRoot, nodePath: process.execPath });
    const report = await diagnoseIntegration({
      configDir,
      sourceRoot,
      mpvExecutable: join(tempDir, process.platform === "win32" ? "mpv.com" : "mpv"),
      env: {
        PATH: providerDir,
        PATHEXT: process.platform === "win32" ? ".EXE;.COM" : undefined,
      },
      runVersion: async () => ({ ok: true, output: "mpv v0.41.0" }),
    });
    assert.equal(report.ok, true, JSON.stringify(report.checks));
    assert.equal(report.summary.fail, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("configuration merge and mpv version parsing are stable", () => {
  const merged = mergeConfig("# note\n# backend=none\nbackend=claude\nagent_access=unrestricted\n", {
    backend: "codex",
  });
  assert.equal((merged.match(/^backend=/gm) ?? []).length, 1);
  assert.equal(parseConfig(merged).backend, "codex");
  assert.equal(parseConfig(merged).agent_access, "unrestricted");
  assert.equal(parseConfig(merged).mpv_access, "guarded");
  assert.deepEqual(parseMpvVersion("mpv v0.41.0-689-gabc"), { major: 0, minor: 41 });
});

test("configuration merge activates documented template settings in place", () => {
  const merged = mergeConfig("# backend=none\n# agent_access=restricted\n# mpv_access=guarded\n", {
    backend: "opencode",
  });
  assert.match(merged, /^backend=opencode/m);
  assert.match(merged, /^agent_access=restricted/m);
  assert.match(merged, /^mpv_access=guarded/m);
});
