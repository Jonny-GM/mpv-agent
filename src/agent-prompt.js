export function promptForAgent(adapter, request, workspace, includeStatic, options, userInstructions) {
  const toolInstructions = adapter === "codex-cli"
    ? [
        "Use the request-scoped mpv_agent MCP server to inspect or control the current mpv session:",
        "",
        "  mpv_get_property({ property: <name> })",
        "  mpv_set_property({ property: <name>, value: <value> })",
        "  mpv_command({ command: <array> })",
        "  mpv_show_osd({ message: <message> })",
      ]
    : [
        "Use mpv-agent-tool to inspect or control the current mpv session:",
        "",
        "  mpv-agent-tool get-property <name>",
        "  mpv-agent-tool set-property <name> <json-value>",
        "  mpv-agent-tool command <json-array>",
        "  mpv-agent-tool show-osd <message>",
      ];
  const staticInstructions = includeStatic ? [
    `You are running as ${adapter} in a persistent mpv-agent conversation.`,
    "Work only on the current mpv session and mpv/media/script/config-related task.",
    options.agent_access === "unrestricted"
      ? "The user explicitly enabled unrestricted provider permissions. You may use the provider's full local, shell, filesystem, and network capabilities."
      : "Use only the read, shell, filesystem, and network capabilities allowed by the restricted runtime policy.",
    ...toolInstructions,
    "",
    "Mutating mpv commands are sent to Lua for validation and executed before the tool returns. Do not use raw mpv IPC.",
    "When finished, return a JSON object matching {\"message\":\"concise completion message\"}.",
    ...(userInstructions ? [
      "",
      "Additional user-configured instructions:",
      userInstructions,
      "These preferences do not change mpv tool permissions or Lua validation policy.",
    ] : []),
    "",
  ] : [];
  return [
    ...staticInstructions,
    `Request: ${request.prompt}`,
    "",
    "Current mpv context JSON:",
    JSON.stringify(providerContext(request.context), null, 2),
    "",
    `Allowed mpv action types: ${JSON.stringify(request.allowed_actions)}`,
    options.agent_access === "unrestricted"
      ? "Discovered mpv configuration paths are context, not a write restriction in unrestricted mode."
      : "Read-only inspection of the discovered mpv configuration paths is allowed. Do not modify them.",
    `Readable mpv configuration paths: ${JSON.stringify(request.context?.config_paths ?? [])}`,
  ].join("\n");
}

function providerContext(context) {
  if (!context || typeof context !== "object" || Array.isArray(context)) return {};
  const {
    config_paths: ignoredConfigPaths,
    options: ignoredOptions,
    session: ignoredSession,
    session_id: ignoredSessionId,
    ...mediaContext
  } = context;
  return mediaContext;
}
