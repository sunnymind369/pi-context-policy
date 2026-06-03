import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import contextPolicy, {
  applyContextPolicy,
  classifyPathSources,
  filterMcpToolsFromProviderPayload,
  getContextPolicyArgumentCompletions,
  getResolvedPolicy,
  shouldKeepMcpToolName,
  shouldKeepSkill,
} from "../extensions/context-policy.js";

const normalizePath = (path) => resolve(path).replace(/\\/g, "/");

const withEnv = async (name, value, fn) => {
  const previous = process.env[name];
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = previous;
    }
  }
};

const formatPrompt = ({ contextFiles, skills, cwd }) => {
  let prompt = "Base prompt";
  if (contextFiles.length > 0) {
    prompt += "\n\n<project_context>\n\nProject-specific instructions and guidelines:\n\n";
    for (const file of contextFiles) {
      prompt += `<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>\n\n`;
    }
    prompt += "</project_context>\n";
  }
  if (skills.length > 0) {
    prompt += "\n\nThe following skills provide specialized instructions for specific tasks.\n";
    prompt += "Use the read tool to load a skill's file when the task matches its description.\n";
    prompt += "When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.\n\n";
    prompt += "<available_skills>\n";
    for (const skill of skills) {
      prompt += "  <skill>\n";
      prompt += `    <name>${skill.name}</name>\n`;
      prompt += `    <description>${skill.description}</description>\n`;
      prompt += `    <location>${skill.filePath}</location>\n`;
      prompt += "  </skill>\n";
    }
    prompt += "</available_skills>";
  }
  prompt += `\nCurrent date: 2026-05-28\nCurrent working directory: ${cwd}`;
  return prompt;
};

const formatMarkdownPrompt = ({ contextFiles, cwd }) => {
  let prompt = "Base prompt";
  if (contextFiles.length > 0) {
    prompt += "\n\n# Project Context\n\nProject-specific instructions and guidelines:\n\n";
    for (const file of contextFiles) {
      prompt += `## ${file.path}\n\n${file.content}\n\n`;
    }
  }
  prompt += `\nCurrent date: 2026-05-28\nCurrent working directory: ${cwd}`;
  return prompt;
};

const skill = (name, filePath, sourceInfo = {}) => ({
  name,
  description: `${name} description`,
  filePath,
  baseDir: filePath.endsWith("SKILL.md") ? filePath.slice(0, -"/SKILL.md".length) : filePath,
  sourceInfo: { path: filePath, source: "local", scope: "user", origin: "top-level", ...sourceInfo },
  disableModelInvocation: false,
});

const captureContextPolicyDefinition = () => {
  let commandDefinition;
  contextPolicy({
    registerCommand(name, definition) {
      if (name === "context-policy") {
        commandDefinition = definition;
      }
    },
    on() {},
  });
  assert.equal(typeof commandDefinition?.handler, "function");
  return commandDefinition;
};

const captureContextPolicyCommand = () => captureContextPolicyDefinition().handler;

const makeCommandContext = (cwd) => {
  const notifications = [];
  return {
    notifications,
    ctx: {
      cwd,
      hasUI: true,
      ui: {
        notify: (message, type) => notifications.push({ message, type }),
        setStatus() {},
      },
    },
  };
};

test("classifyPathSources tags harness, repo, and imported skill locations", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-policy-sources-"));
  const agentDir = join(root, ".omp", "agent");
  const projectRoot = join(root, "repo");
  assert.deepEqual(classifyPathSources(join(agentDir, "AGENTS.md"), { agentDir, projectRoot }), ["agents", "pi"]);
  assert.deepEqual(classifyPathSources(join(projectRoot, ".codex", "skills", "x", "SKILL.md"), { agentDir, projectRoot }), ["codex", "project"]);
  assert.deepEqual(classifyPathSources(join(projectRoot, ".agents", "skills", "x", "SKILL.md"), { agentDir, projectRoot }), ["agents", "project"]);
});

test("applyContextPolicy strips context files and skills by source", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-policy-apply-"));
  const agentDir = join(root, ".omp", "agent");
  const cwd = join(root, "repo");
  mkdirSync(cwd, { recursive: true });
  const contextFiles = [
    { path: join(root, ".codex", "AGENTS.md"), content: "CODEX" },
    { path: join(cwd, "AGENTS.md"), content: "PROJECT" },
  ];
  const skills = [
    skill("codex-skill", join(root, ".codex", "skills", "codex-skill", "SKILL.md")),
    skill("project-skill", join(cwd, ".pi", "skills", "project-skill", "SKILL.md"), { scope: "project" }),
  ];
  const prompt = formatPrompt({ contextFiles, skills, cwd });
  const result = applyContextPolicy(
    prompt,
    {
      enabled: true,
      contextFiles: { default: true, sources: { codex: false }, paths: {} },
      skills: { default: true, sources: { codex: false }, names: {}, paths: {} },
    },
    { cwd, contextFiles, skills },
  );
  assert.deepEqual(result.removedContextFiles, [contextFiles[0].path]);
  assert.deepEqual(result.removedSkills, ["codex-skill"]);
  assert.equal(result.prompt.includes("CODEX"), false);
  assert.equal(result.prompt.includes("PROJECT"), true);
  assert.equal(result.prompt.includes("codex-skill"), false);
  assert.equal(result.prompt.includes("project-skill"), true);
  assert.equal(result.prompt.includes("Current date: 2026-05-28"), true);
});

test("applyContextPolicy parses XML prompt context when options omit contextFiles", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-policy-xml-fallback-"));
  const cwd = join(root, "repo");
  mkdirSync(cwd, { recursive: true });
  const contextFiles = [
    { path: join(root, ".codex", "AGENTS.md"), content: "CODEX" },
    { path: join(cwd, "AGENTS.md"), content: "PROJECT" },
  ];
  const result = applyContextPolicy(
    formatPrompt({ contextFiles, skills: [], cwd }),
    {
      enabled: true,
      contextFiles: { default: true, sources: { codex: false }, paths: {} },
      skills: { default: true, sources: {}, names: {}, paths: {} },
    },
    { cwd },
  );
  assert.deepEqual(result.removedContextFiles, [contextFiles[0].path]);
  assert.equal(result.prompt.includes("CODEX"), false);
  assert.equal(result.prompt.includes("PROJECT"), true);
});

test("applyContextPolicy parses markdown prompt context when options omit contextFiles", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-policy-md-fallback-"));
  const cwd = join(root, "repo");
  mkdirSync(cwd, { recursive: true });
  const contextFiles = [
    { path: join(root, ".claude", "CLAUDE.md"), content: "CLAUDE" },
    { path: join(cwd, "AGENTS.md"), content: "PROJECT" },
  ];
  const result = applyContextPolicy(
    formatMarkdownPrompt({ contextFiles, cwd }),
    {
      enabled: true,
      contextFiles: { default: true, sources: { claude: false }, paths: {} },
      skills: { default: true, sources: {}, names: {}, paths: {} },
    },
    { cwd },
  );
  assert.deepEqual(result.removedContextFiles, [contextFiles[0].path]);
  assert.equal(result.prompt.includes("CLAUDE"), false);
  assert.equal(result.prompt.includes("PROJECT"), true);
  assert.equal(result.prompt.includes("Current date: 2026-05-28"), true);
});

test("explicit skill name allow overrides a denied source", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-policy-skill-"));
  const cwd = join(root, "repo");
  const claudeSkill = skill("keep-me", join(root, ".claude", "skills", "keep-me", "SKILL.md"));
  assert.equal(
    shouldKeepSkill(
      claudeSkill,
      {
        enabled: true,
        contextFiles: { default: true, sources: {}, paths: {} },
        skills: { default: true, sources: { claude: false }, names: { "keep-me": true }, paths: {} },
      },
      { cwd, projectRoot: cwd, agentDir: join(root, ".omp", "agent") },
    ),
    true,
  );
});

test("legacy local-agents-only marker still strips global AGENTS and CLAUDE files", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-policy-legacy-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "repo");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "local-agents-only"), "\n");
  const contextFiles = [
    { path: join(agentDir, "AGENTS.md"), content: "GLOBAL" },
    { path: join(cwd, "AGENTS.md"), content: "LOCAL" },
  ];
  await withEnv("PI_CODING_AGENT_DIR", agentDir, async () => {
    await withEnv("PI_CONTEXT_POLICY", undefined, async () => {
      const { policy, mode } = getResolvedPolicy(cwd);
      assert.equal(mode.enabled, true);
      assert.equal(mode.source, "legacy-marker");
      const result = applyContextPolicy(formatPrompt({ contextFiles, skills: [], cwd }), policy, { cwd, contextFiles, skills: [] });
      assert.deepEqual(result.removedContextFiles, [join(agentDir, "AGENTS.md")]);
      assert.equal(result.prompt.includes("GLOBAL"), false);
      assert.equal(result.prompt.includes("LOCAL"), true);
    });
  });
});

test("environment false override disables marker-enabled policy", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-policy-env-"));
  const cwd = join(root, "repo");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "context-policy"), "\n");
  await withEnv("PI_CONTEXT_POLICY", "0", async () => {
    const { mode } = getResolvedPolicy(cwd);
    assert.equal(mode.enabled, false);
    assert.equal(mode.source, "env");
  });
});

test("project policy source wins over redundant context marker", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-policy-project-source-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "repo");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "context-policy"), "\n");
  writeFileSync(join(cwd, ".pi", "context-policy.json"), JSON.stringify({ enabled: true }), "utf8");
  await withEnv("PI_CODING_AGENT_DIR", agentDir, async () => {
    const { mode } = getResolvedPolicy(cwd);
    assert.equal(mode.enabled, true);
    assert.equal(mode.source, "project-config");
  });
});

test("explicit project disabled policy beats stale context marker", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-policy-project-off-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "repo");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "context-policy"), "\n");
  writeFileSync(join(cwd, ".pi", "context-policy.json"), JSON.stringify({ enabled: false }), "utf8");
  await withEnv("PI_CODING_AGENT_DIR", agentDir, async () => {
    const { mode } = getResolvedPolicy(cwd);
    assert.equal(mode.enabled, false);
    assert.equal(mode.source, "project-config");
  });
});

test("empty context-policy command shows status and command options", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-policy-help-"));
  const cwd = join(root, "repo");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "context-policy"), "\n");
  const handler = captureContextPolicyCommand();
  const { ctx, notifications } = makeCommandContext(cwd);
  await handler("", ctx);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].type, "info");
  assert.match(notifications[0].message, /Context Policy/);
  assert.match(notifications[0].message, /Sources \(set any source to keep\/drop/);
  assert.match(notifications[0].message, /\/context-policy source <source\|all> <on\|off>/);
  assert.match(notifications[0].message, /Sources: pi, claude, codex, agents, project, package, other, all/);
});

test("default command changes policy default for selected target", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-policy-default-command-"));
  const cwd = join(root, "repo");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "context-policy"), "\n");
  const handler = captureContextPolicyCommand();
  const { ctx, notifications } = makeCommandContext(cwd);
  await handler("default off skills", ctx);
  assert.equal(notifications.at(-1).message, `Set skills default to drop for ${normalizePath(cwd)}`);
  const { policy, mode } = getResolvedPolicy(cwd);
  assert.equal(mode.enabled, true);
  assert.equal(policy.skills.default, false);
  assert.equal(policy.contextFiles.default, true);
});

test("context-policy command exposes argument completions", () => {
  const definition = captureContextPolicyDefinition();
  assert.equal(definition.getArgumentCompletions, getContextPolicyArgumentCompletions);
  assert.equal(getContextPolicyArgumentCompletions("")?.some((item) => item.value === "source "), true);
  assert.deepEqual(getContextPolicyArgumentCompletions("source cl")?.map((item) => item.value), ["source claude "]);
  assert.equal(getContextPolicyArgumentCompletions("source claude ")?.some((item) => item.value === "source claude off "), true);
  assert.equal(getContextPolicyArgumentCompletions("default off ")?.some((item) => item.value === "default off skills "), true);
});

test("context-policy does not publish footer status", () => {
  let sessionStartHandler;
  const statusUpdates = [];
  contextPolicy({
    registerCommand() {},
    on(event, handler) {
      if (event === "session_start") {
        sessionStartHandler = handler;
      }
    },
  });
  assert.equal(typeof sessionStartHandler, "function");
  sessionStartHandler({}, {
    cwd: "/tmp/context-policy-status",
    hasUI: true,
    ui: {
      setStatus: (key, value) => statusUpdates.push({ key, value }),
    },
  });
  assert.deepEqual(statusUpdates, [{ key: "context-policy", value: undefined }]);
});


test("mcp policy filters provider payload tools by default and server override", () => {
  const policy = {
    enabled: true,
    contextFiles: { default: true, sources: {}, paths: {} },
    skills: { default: true, sources: {}, names: {}, paths: {} },
    mcp: { default: false, servers: { cloudflare: true }, tools: {} },
  };
  assert.equal(shouldKeepMcpToolName("mcp__brightdata_search_engine", policy), false);
  assert.equal(shouldKeepMcpToolName("mcp__cloudflare_cloudflare_docs_search_cloudflare_documentation", policy), true);
  assert.equal(shouldKeepMcpToolName("read", policy), true);
  const payload = {
    model: "test",
    tools: [
      { type: "function", name: "mcp__brightdata_search_engine" },
      { type: "function", name: "mcp__cloudflare_cloudflare_docs_search_cloudflare_documentation" },
      { type: "function", name: "read" },
      { type: "function", function: { name: "mcp__brightdata_search_engine_batch" } },
    ],
  };
  const filtered = filterMcpToolsFromProviderPayload(payload, policy);
  assert.deepEqual(filtered.tools.map((tool) => tool.name ?? tool.function.name), [
    "mcp__cloudflare_cloudflare_docs_search_cloudflare_documentation",
    "read",
  ]);
});

test("mcp command updates default policy", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-policy-mcp-command-"));
  const cwd = join(root, "repo");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "context-policy"), "\n");
  const handler = captureContextPolicyCommand();
  const { ctx, notifications } = makeCommandContext(cwd);
  await handler("mcp off", ctx);
  assert.equal(notifications.at(-1).message, `Set MCP default to drop for ${normalizePath(cwd)}`);
  const { policy } = getResolvedPolicy(cwd);
  assert.equal(policy.mcp.default, false);
});

test("mcp-disable-all writes known disabled server list", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-policy-mcp-disable-all-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "repo");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {}, disabledServers: ["existing"] }), "utf8");
  writeFileSync(join(cwd, ".pi", "context-policy"), "\n");
  const handler = captureContextPolicyCommand();
  const { ctx, notifications } = makeCommandContext(cwd);
  await withEnv("PI_CODING_AGENT_DIR", agentDir, async () => {
    await handler("mcp-disable-all", ctx);
  });
  assert.match(notifications.at(-1).message, /Disabled \d+ known MCP servers/);
  const mcpConfig = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8"));
  assert.equal(mcpConfig.disabledServers.includes("brightdata"), true);
  assert.equal(mcpConfig.disabledServers.includes("cloudflare:cloudflare-docs"), true);
  assert.equal(mcpConfig.disabledServers.includes("existing"), true);
  const projectPolicy = JSON.parse(readFileSync(join(cwd, ".pi", "context-policy.json"), "utf8"));
  assert.equal(projectPolicy.mcp.default, false);
});


test("mcp-enable-server expands provider prefixes", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-policy-mcp-prefix-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "repo");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({
    mcpServers: {},
    disabledServers: ["cloudflare:cloudflare-api", "cloudflare:cloudflare-docs", "brightdata"],
  }), "utf8");
  writeFileSync(join(cwd, ".pi", "context-policy"), "\n");
  const handler = captureContextPolicyCommand();
  const { ctx, notifications } = makeCommandContext(cwd);
  await withEnv("PI_CODING_AGENT_DIR", agentDir, async () => {
    await handler("mcp-enable-server cloudflare", ctx);
  });
  assert.match(notifications.at(-1).message, /Enabled 5 MCP servers/);
  const mcpConfig = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8"));
  assert.equal(mcpConfig.disabledServers.includes("cloudflare:cloudflare-api"), false);
  assert.equal(mcpConfig.disabledServers.includes("cloudflare:cloudflare-docs"), false);
  assert.equal(mcpConfig.disabledServers.includes("brightdata"), true);
  const projectPolicy = JSON.parse(readFileSync(join(cwd, ".pi", "context-policy.json"), "utf8"));
  assert.equal(projectPolicy.mcp.servers["cloudflare:cloudflare-api"], true);
  assert.equal(projectPolicy.mcp.servers["cloudflare:cloudflare-docs"], true);
});
