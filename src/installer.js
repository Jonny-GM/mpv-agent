import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  copyFile,
  mkdir,
  readFile,
  stat,
  writeFile,
  constants as fsConstants,
} from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BACKEND_DEFINITIONS,
  BUILTIN_PROVIDER_BACKENDS,
  SHORTCUT_DEFAULTS,
  configurationError,
} from "./config.js";

const SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BUILTIN_PROVIDER_BACKEND_SET = new Set(BUILTIN_PROVIDER_BACKENDS);

export async function runSetupCommand(command, args, stdout = process.stdout, env = process.env) {
  const options = parseSetupArgs(args);
  const mpvExecutable = await resolveMpvExecutable(env);
  const configDir = await discoverConfigDir({
    explicit: options.configDir,
    env,
    platform: process.platform,
    mpvExecutable,
  });

  if (command === "doctor") {
    const report = await diagnoseIntegration({ configDir, mpvExecutable, env });
    if (options.json) stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else stdout.write(formatDoctorReport(report));
    return report.summary.fail > 0 ? 1 : 0;
  }

  if (command !== "install" && command !== "update") {
    throw new Error(`Unknown setup command '${command}'.`);
  }
  const result = await installIntegration({
    configDir,
    agentAccess: options.agentAccess,
    mpvAccess: options.mpvAccess,
  });
  stdout.write(`${command === "update" ? "Updated" : "Installed"} mpv-agent in ${result.configDir}\n`);
  stdout.write(`  script:   ${result.scriptPath}\n`);
  stdout.write(`  config:   ${result.configPath}\n`);
  stdout.write(`  backend:  ${result.backend}\n`);
  if (result.backupDir) stdout.write(`  backup:   ${result.backupDir}\n`);
  const openHint = result.keyToggle.toLowerCase() === "none"
    ? "invoke the mpv_agent/prompt script binding"
    : `press ${shortcutLabel(result.keyToggle)}`;
  stdout.write(`Restart mpv, ${openHint}, and run \`node scripts/setup.js doctor\` if anything does not open.\n`);
  return 0;
}

export async function installIntegration({
  configDir,
  agentAccess,
  mpvAccess,
  sourceRoot = SOURCE_ROOT,
  nodePath = process.execPath,
  now = new Date(),
}) {
  if (!configDir) throw new Error("Could not determine the mpv configuration directory; use --config-dir.");
  assertSupportedPlatform();
  assertNodeVersion();

  const selectedDir = resolve(configDir);
  const scriptPath = join(selectedDir, "scripts", "mpv-agent.lua");
  const optsDir = join(selectedDir, "script-opts");
  const configPath = join(optsDir, "mpv-agent.conf");
  const manifestPath = join(optsDir, "mpv-agent.install.json");
  const sourceScript = join(sourceRoot, "mpv-agent.lua");
  const sourceConfig = join(sourceRoot, "script-opts", "mpv-agent.conf");
  const cliPath = join(sourceRoot, "bin", "mpv-agent.js");
  const packagePath = join(sourceRoot, "package.json");
  const [lua, configTemplate, existingConfig, existingManifest, packageText] = await Promise.all([
    readRequired(sourceScript, "Bundled mpv-agent.lua is missing"),
    readRequired(sourceConfig, "Bundled mpv-agent.conf is missing"),
    readOptional(configPath),
    readJsonOptional(manifestPath),
    readRequired(packagePath, "mpv-agent package.json is missing"),
    ensureFile(cliPath, "mpv-agent helper CLI is missing"),
  ]);

  const config = mergeConfig(existingConfig ?? configTemplate, {
    backend: existingConfig === null ? "none" : undefined,
    agent_access: agentAccess,
    mpv_access: mpvAccess,
  });
  const values = parseConfig(config);
  validateConfiguration(values);

  const packageVersion = JSON.parse(packageText).version ?? "unknown";
  const luaHash = sha256(lua);
  const previousLua = await readOptional(scriptPath);
  const changedFiles = [];
  if (previousLua !== null && previousLua !== lua) changedFiles.push([scriptPath, join("scripts", "mpv-agent.lua")]);
  if (existingConfig !== null && existingConfig !== config) {
    changedFiles.push([configPath, join("script-opts", "mpv-agent.conf")]);
  }

  let backupDir;
  if (changedFiles.length > 0) {
    backupDir = join(selectedDir, "mpv-agent-backups", timestamp(now));
    for (const [source, relative] of changedFiles) {
      const destination = join(backupDir, relative);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(source, destination);
    }
  }

  await mkdir(dirname(scriptPath), { recursive: true });
  await mkdir(optsDir, { recursive: true });
  await writeFile(scriptPath, lua);
  await writeFile(configPath, config);
  const manifest = {
    schema_version: 1,
    config_dir: selectedDir,
    node_path: resolve(nodePath),
    cli_path: cliPath,
    package_version: packageVersion,
    lua_sha256: luaHash,
    installed_at: existingManifest?.installed_at ?? now.toISOString(),
    updated_at: now.toISOString(),
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  return {
    configDir: selectedDir,
    scriptPath,
    configPath,
    manifestPath,
    backupDir,
    backend: values.backend,
    agent_access: values.agent_access,
    mpv_access: values.mpv_access,
    keyToggle: values.key_toggle ?? SHORTCUT_DEFAULTS.key_toggle,
    luaHash,
  };
}

export async function diagnoseIntegration({
  configDir,
  mpvExecutable,
  env = process.env,
  sourceRoot = SOURCE_ROOT,
  runVersion = runVersionCommand,
}) {
  const checks = [];
  add(checks, ["platform", ["win32", "linux", "darwin"].includes(process.platform) ? "pass" : "fail",
    `host platform is ${process.platform}`]);
  add(checks, ["node", Number(process.versions.node.split(".")[0]) >= 20 ? "pass" : "fail",
    `Node.js ${process.versions.node} (20 or newer required)`]);

  if (!mpvExecutable) {
    add(checks, ["mpv", "fail", "mpv executable was not found on PATH or through MPV"]);
  } else {
    const version = await runVersion(mpvExecutable);
    const parsed = parseMpvVersion(version.output);
    add(checks, ["mpv", version.ok && parsed && versionAtLeast(parsed, 0, 41) ? "pass" : "fail",
      version.ok
        ? `mpv ${parsed ? `${parsed.major}.${parsed.minor}` : "version could not be parsed"} at ${mpvExecutable}`
        : `mpv could not be executed at ${mpvExecutable}: ${version.error}`]);
  }

  const selectedDir = configDir ? resolve(configDir) : undefined;
  if (!selectedDir) {
    add(checks, ["config-dir", "fail", "mpv configuration directory could not be determined"]);
    return doctorReport(selectedDir, checks);
  }
  const configDirExists = await isDirectory(selectedDir);
  add(checks, ["config-dir", configDirExists ? "pass" : "fail", `mpv configuration directory: ${selectedDir}`]);
  if (configDirExists) {
    const writable = await canWrite(selectedDir);
    add(checks, ["config-write", writable ? "pass" : "fail",
      writable ? "mpv configuration directory is writable" : "mpv configuration directory is not writable"]);
  }

  const scriptPath = join(selectedDir, "scripts", "mpv-agent.lua");
  const sourceLua = await readOptional(join(sourceRoot, "mpv-agent.lua"));
  const installedLua = await readOptional(scriptPath);
  if (installedLua === null) {
    add(checks, ["script", "fail", `installed script is missing: ${scriptPath}`]);
  } else if (sourceLua !== null && sha256(installedLua) !== sha256(sourceLua)) {
    add(checks, ["script", "fail", "installed mpv-agent.lua differs from this package; run update"]);
  } else {
    add(checks, ["script", "pass", `installed Lua script is current: ${scriptPath}`]);
  }

  const manifestPath = join(selectedDir, "script-opts", "mpv-agent.install.json");
  const manifest = await readJsonOptional(manifestPath);
  add(checks, ["manifest", manifest?.schema_version === 1 ? "pass" : "warn",
    manifest?.schema_version === 1
      ? `install manifest is valid for package ${manifest.package_version}`
      : "install manifest is missing or invalid; run install/update to adopt this setup"]);

  const configPath = join(selectedDir, "script-opts", "mpv-agent.conf");
  const configText = await readOptional(configPath);
  if (configText === null) {
    add(checks, ["config", "fail", `configuration is missing: ${configPath}`]);
    return doctorReport(selectedDir, checks);
  }
  const values = parseConfig(configText);
  try {
    validateConfiguration(values);
    add(checks, ["config", "pass", `configuration selects backend=${values.backend}, agent_access=${values.agent_access}, mpv_access=${values.mpv_access}`]);
  } catch (error) {
    add(checks, ["config", "fail", error.message]);
  }
  const nodeExecutable = manifest?.node_path ?? "";
  const resolvedHelper = await resolveExecutable(nodeExecutable, env);
  add(checks, ["helper", resolvedHelper ? "pass" : "fail",
    resolvedHelper ? `Node executable: ${resolvedHelper}` : `manifest Node executable is not executable: ${nodeExecutable || "<empty>"}`]);
  const helperScript = manifest?.cli_path ?? "";
  add(checks, ["helper-script", helperScript && await isFile(helperScript) ? "pass" : "fail",
    helperScript ? `helper script: ${helperScript}` : "manifest does not name the helper entrypoint"]);

  if (BUILTIN_PROVIDER_BACKEND_SET.has(values.backend)) {
    const provider = await resolveExecutable(BACKEND_DEFINITIONS[values.backend].command, env);
    add(checks, ["provider", provider ? "pass" : "fail",
      provider ? `${values.backend} provider CLI: ${provider}` : `${values.backend} provider CLI was not found on PATH`]);
  } else if (values.backend === "openai-api") {
    const keyName = values.openai_api_key_env || "OPENAI_API_KEY";
    add(checks, ["provider-auth", env[keyName] ? "pass" : "fail",
      env[keyName] ? `${keyName} is set` : `${keyName} is not set`]);
  } else if (values.backend === "none") {
    add(checks, ["provider", "warn", "backend=none; select a backend in mpv-agent.conf before testing prompts"]);
  } else if (values.backend === "custom-action" && values.custom_command) {
    add(checks, ["provider", "pass", "custom_command is configured (not executed by doctor)"]);
  }

  return doctorReport(selectedDir, checks);
}

export async function discoverConfigDir({ explicit, env = process.env, platform = process.platform, mpvExecutable }) {
  if (explicit) return resolve(expandHome(explicit));
  if (env.MPV_CONFIG_DIR) return resolve(expandHome(env.MPV_CONFIG_DIR));
  if (mpvExecutable) {
    const executableDir = dirname(mpvExecutable);
    const portable = join(executableDir, "portable_config");
    if (await isDirectory(portable)) return portable;
    for (const marker of ["scripts", "script-opts", "mpv.conf"]) {
      if (await exists(join(executableDir, marker))) return executableDir;
    }
    const childConfig = join(executableDir, "mpv");
    for (const marker of ["scripts", "script-opts", "mpv.conf"]) {
      if (await exists(join(childConfig, marker))) return childConfig;
    }
  }
  if (platform === "win32") return resolve(env.APPDATA || join(homedir(), "AppData", "Roaming"), "mpv");
  return resolve(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "mpv");
}

export function mergeConfig(existing, updates) {
  let lines = String(existing || "").replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const desired = {
    backend: updates.backend,
    agent_access: updates.agent_access,
    mpv_access: updates.mpv_access,
  };
  const current = parseConfig(lines.join("\n"));
  if (desired.backend === undefined) desired.backend = current.backend;
  if (desired.agent_access === undefined) {
    desired.agent_access = current.agent_access ?? "restricted";
  }
  if (desired.mpv_access === undefined) desired.mpv_access = current.mpv_access ?? "guarded";
  for (const [key, value] of Object.entries(desired)) {
    if (value !== undefined) lines = setConfigLine(lines, key, value);
  }
  return `${lines.join("\n")}\n`;
}

export function parseConfig(text) {
  return Object.fromEntries(Object.entries(parseConfigRaw(text)).map(([key, value]) => [key, unquote(value)]));
}

function parseConfigRaw(text) {
  const values = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*(.*?)\s*$/);
    if (match && !line.trimStart().startsWith("#")) values[match[1]] = match[2];
  }
  return values;
}

export function validateConfiguration(values) {
  const backend = values.backend ?? "none";
  const agentAccess = values.agent_access ?? "restricted";
  const mpvAccess = values.mpv_access ?? "guarded";
  const error = configurationError({ ...values, backend, agent_access: agentAccess, mpv_access: mpvAccess });
  if (error) throw new Error(error);
}

export function parseMpvVersion(output) {
  const match = String(output || "").match(/\bmpv\s+v?(\d+)\.(\d+)/i);
  return match ? { major: Number(match[1]), minor: Number(match[2]) } : undefined;
}

function parseSetupArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") options.json = true;
    else if (arg === "--config-dir") options.configDir = requiredValue(args, ++index, arg);
    else if (arg === "--agent-access") options.agentAccess = requiredValue(args, ++index, arg);
    else if (arg === "--mpv-access") options.mpvAccess = requiredValue(args, ++index, arg);
    else throw new Error(`Unknown setup option '${arg}'.`);
  }
  if (options.agentAccess !== undefined && !["restricted", "unrestricted"].includes(options.agentAccess)) {
    throw new Error("--agent-access must be restricted or unrestricted.");
  }
  if (options.mpvAccess !== undefined && !["guarded", "ask", "unrestricted"].includes(options.mpvAccess)) {
    throw new Error("--mpv-access must be guarded, ask, or unrestricted.");
  }
  return options;
}

function shortcutLabel(value) {
  const labels = { ctrl: "Ctrl", shift: "Shift", alt: "Alt", meta: "Meta", enter: "Enter", esc: "Esc" };
  return String(value).split("+").map((part) => labels[part.toLowerCase()]
    ?? (part.length === 1 ? part.toUpperCase() : part)).join("+");
}

async function resolveMpvExecutable(env) {
  if (env.MPV) return resolveExecutable(env.MPV, env);
  return resolveExecutable("mpv", env);
}

async function resolveExecutable(command, env) {
  const candidate = unquote(command);
  if (!candidate) return undefined;
  if (isAbsolute(candidate) || candidate.includes("/") || candidate.includes("\\")) {
    return await isFile(candidate) ? resolve(candidate) : undefined;
  }
  const extensions = process.platform === "win32"
    ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";")
    : [""];
  for (const directory of String(env.PATH || "").split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const path = join(directory, process.platform === "win32" ? `${candidate}${extension}` : candidate);
      if (await isFile(path)) return resolve(path);
    }
  }
  return undefined;
}

function setConfigLine(lines, key, value) {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^\\s*${escapedKey}\\s*=`);
  const commentedPattern = new RegExp(`^\\s*#\\s*${escapedKey}\\s*=`);
  const result = [];
  let written = false;
  for (const line of lines) {
    if (pattern.test(line) || (!written && commentedPattern.test(line))) {
      if (!written) result.push(`${key}=${value}`);
      written = true;
    } else result.push(line);
  }
  if (!written) result.push(`${key}=${value}`);
  return result;
}

function quoteConfigPath(path) {
  return `"${String(path).replaceAll('"', '\\"')}"`;
}

function unquote(value) {
  const text = String(value || "").trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1);
  }
  return text;
}

function doctorReport(configDir, checks) {
  const summary = { pass: 0, warn: 0, fail: 0 };
  for (const check of checks) summary[check.status] += 1;
  return { ok: summary.fail === 0, config_dir: configDir, checks, summary };
}

function formatDoctorReport(report) {
  const lines = [`mpv-agent doctor${report.config_dir ? ` — ${report.config_dir}` : ""}`];
  for (const check of report.checks) lines.push(`${check.status.toUpperCase().padEnd(4)} ${check.message}`);
  lines.push(`Summary: ${report.summary.pass} passed, ${report.summary.warn} warnings, ${report.summary.fail} failed`);
  return `${lines.join("\n")}\n`;
}

function add(checks, [id, status, message]) {
  checks.push({ id, status, message });
}

function versionAtLeast(version, major, minor) {
  return version.major > major || (version.major === major && version.minor >= minor);
}

function assertSupportedPlatform() {
  if (!["win32", "linux", "darwin"].includes(process.platform)) {
    throw new Error(`Unsupported installer platform '${process.platform}'.`);
  }
}

function assertNodeVersion() {
  if (Number(process.versions.node.split(".")[0]) < 20) throw new Error("mpv-agent requires Node.js 20 or newer.");
}

async function runVersionCommand(executable) {
  return new Promise((resolveResult) => {
    const child = spawn(executable, ["--version"], { shell: false, windowsHide: true });
    let output = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolveResult(result);
    };
    const timer = setTimeout(() => finish({ ok: false, output, error: "version check timed out" }), 5000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", (error) => finish({ ok: false, output, error: error.message }));
    child.on("close", (code) => finish({ ok: code === 0, output, error: code === 0 ? undefined : `exit ${code}` }));
  });
}

async function readRequired(path, message) {
  try { return await readFile(path, "utf8"); }
  catch { throw new Error(`${message}: ${path}`); }
}

async function readOptional(path) {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function readJsonOptional(path) {
  const value = await readOptional(path);
  if (value === null) return undefined;
  try { return JSON.parse(value); }
  catch { return undefined; }
}

async function ensureFile(path, message) {
  if (!await isFile(path)) throw new Error(`${message}: ${path}`);
}

async function exists(path) {
  try { await stat(path); return true; }
  catch { return false; }
}

async function isFile(path) {
  try { return (await stat(path)).isFile(); }
  catch { return false; }
}

async function isDirectory(path) {
  try { return (await stat(path)).isDirectory(); }
  catch { return false; }
}

async function canWrite(path) {
  try { await access(path, fsConstants.W_OK); return true; }
  catch { return false; }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function timestamp(now) {
  return now.toISOString().replace(/[:.]/g, "-");
}

function expandHome(path) {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
  return path;
}

function requiredValue(args, index, option) {
  const value = args[index];
  if (!value || value.startsWith("--")) throw new Error(`${option} requires a value.`);
  return value;
}
