// @ts-check

/**
 * Purpose: Filter Pi's loaded context files and skill declarations by source, path, and skill name.
 * Responsibilities: Read project/global context policy, expose slash commands, preserve local-agents-only compatibility,
 * and rewrite only the generated context/skill prompt sections before model calls.
 * Scope: Pi/OMP extension package. It changes the effective model prompt, not startup header discovery output.
 */

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** @typedef {import("@earendil-works/pi-coding-agent").ExtensionAPI} ExtensionAPI */
/** @typedef {import("@earendil-works/pi-coding-agent").ExtensionContext} ExtensionContext */
/** @typedef {import("@earendil-works/pi-coding-agent").BuildSystemPromptOptions} BuildSystemPromptOptions */
/** @typedef {import("@earendil-works/pi-coding-agent").Skill} Skill */
/** @typedef {{ path: string; content: string }} ContextFile */
/** @typedef {"pi" | "claude" | "codex" | "agents" | "project" | "package" | "other"} SourceName */
/** @typedef {Partial<Record<SourceName, boolean>>} SourceSwitches */
/** @typedef {{ default?: boolean; sources?: SourceSwitches; paths?: Record<string, boolean> }} ContextFilePolicy */
/** @typedef {{ default?: boolean; sources?: SourceSwitches; names?: Record<string, boolean>; paths?: Record<string, boolean> }} SkillPolicy */
/** @typedef {{ default?: boolean; servers?: Record<string, boolean>; tools?: Record<string, boolean> }} McpPolicy */
/** @typedef {{ enabled?: boolean; contextFiles?: ContextFilePolicy; skills?: SkillPolicy; mcp?: McpPolicy }} ContextPolicy */
/** @typedef {{ start: string; projectRoot: string; repoId: string; worktreeRoots: string[] }} ProjectState */
/** @typedef {{ enabled: boolean; source: "env" | "context-marker" | "legacy-marker" | "global-config" | "project-config" | "settings" | "default"; legacyLocalOnly: boolean }} Mode */
/** @typedef {{ prompt: string; removedContextFiles: string[]; removedSkills: string[] }} ApplyPolicyResult */

class ConfigError extends Error {
	/**
	 * @param {string} message
	 * @param {unknown} [cause]
	 */
	constructor(message, cause) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = "ConfigError";
	}
}

const COMMAND = "context-policy";
const LEGACY_COMMAND = "local-agents-only";
const MARKER = join(".pi", COMMAND);
const LEGACY_MARKER = join(".pi", LEGACY_COMMAND);
const PROJECT_CONFIG = join(".pi", `${COMMAND}.json`);
const PROJECT_SETTINGS = join(".pi", "settings.json");
const GLOBAL_CONFIG = `${COMMAND}.json`;
const LEGACY_GLOBAL_CONFIG = `${LEGACY_COMMAND}.json`;
const ENV_POLICY = "PI_CONTEXT_POLICY";
const ENV_LEGACY = "PI_LOCAL_AGENTS_ONLY";
const ENV_TRUE = new Set(["1", "true", "yes", "on"]);
const ENV_FALSE = new Set(["0", "false", "no", "off"]);
const SOURCE_NAMES = new Set(["pi", "claude", "codex", "agents", "project", "package", "other"]);
const KNOWN_MCP_SERVERS = [
	"vercel:vercel",
	"postman:postman",
	"figma:figma",
	"cloudflare:cloudflare-api",
	"cloudflare:cloudflare-docs",
	"cloudflare:cloudflare-bindings",
	"cloudflare:cloudflare-builds",
	"cloudflare:cloudflare-observability",
	"brightdata",
];
const PROJECT_CONTEXT_XML_START = "<project_context>";
const PROJECT_CONTEXT_XML_END = "</project_context>";
const PROJECT_CONTEXT_XML_PREFIX = "<project_context>\n\nProject-specific instructions and guidelines:\n\n";
const PROJECT_CONTEXT_HEADER = "\n\n# Project Context\n\nProject-specific instructions and guidelines:\n\n";
const SKILLS_HEADER = "\n\nThe following skills provide specialized instructions for specific tasks.";
const DATE_HEADER = "\nCurrent date:";
const AVAILABLE_SKILLS_START = "<available_skills>";
const AVAILABLE_SKILLS_END = "</available_skills>";
const CONTEXT_MARKDOWN_BLOCK_HEADER = /^## ([^\n]+)\n\n/gm;
const CONTEXT_XML_BLOCK = /<project_instructions path="([^"]+)">\n([\s\S]*?)<\/project_instructions>\n*/g;

/** @returns {ContextPolicy} */
const emptyPolicy = () => ({
	enabled: undefined,
	contextFiles: { default: true, sources: {}, paths: {} },
	skills: { default: true, sources: {}, names: {}, paths: {} },
	mcp: { default: true, servers: {}, tools: {} },
});

const moduleFilePath = fileURLToPath(import.meta.url);

/** @returns {string} */
const getAgentDir = () => {
	const env = process.env.PI_CODING_AGENT_DIR;
	if (env === "~") {
		return homedir();
	}
	if (env?.startsWith("~/")) {
		return join(homedir(), env.slice(2));
	}
	if (env) {
		return env;
	}
	const ompAgentDir = join(homedir(), ".omp", "agent");
	if (moduleFilePath.includes(`${sep}.omp${sep}`) && existsSync(ompAgentDir)) {
		return ompAgentDir;
	}
	return join(homedir(), ".pi", "agent");
};

/** @param {string} path */
const expandHome = (path) => {
	if (path === "~") {
		return homedir();
	}
	if (path.startsWith("~/")) {
		return join(homedir(), path.slice(2));
	}
	return path;
};

/** @param {string} path */
const normalizePath = (path) => resolve(expandHome(path)).replace(/\\/g, "/");

/**
 * @param {string} target
 * @param {string} root
 */
const isUnderPath = (target, root) => {
	const normalizedTarget = normalizePath(target);
	const normalizedRoot = normalizePath(root);
	return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}/`);
};

/** @param {string[]} values */
const uniqueSorted = (values) => [...new Set(values.map(normalizePath))].sort();

/** @param {string} path */
const isGlobalPiDirectory = (path) => {
	const normalizedPath = normalizePath(path);
	const agentDir = normalizePath(getAgentDir());
	return normalizedPath === agentDir || normalizedPath === normalizePath(dirname(agentDir));
};

/** @param {string} [agentDir] */
const getGlobalContextPaths = (agentDir = getAgentDir()) => ["AGENTS.md", "CLAUDE.md"].map((name) => join(agentDir, name));

/** @param {string} projectRoot */
const getMarkerPath = (projectRoot) => join(projectRoot, MARKER);

/** @param {string} projectRoot */
const getLegacyMarkerPath = (projectRoot) => join(projectRoot, LEGACY_MARKER);

/** @param {string} projectRoot */
const getProjectConfigPath = (projectRoot) => join(projectRoot, PROJECT_CONFIG);

/** @param {string} projectRoot */
const getProjectSettingsPath = (projectRoot) => join(projectRoot, PROJECT_SETTINGS);

/** @param {string} [agentDir] */
const getGlobalConfigPath = (agentDir = getAgentDir()) => join(agentDir, GLOBAL_CONFIG);

/** @param {string} [agentDir] */
const getLegacyGlobalConfigPath = (agentDir = getAgentDir()) => join(agentDir, LEGACY_GLOBAL_CONFIG);

/** @param {string} [agentDir] */
const getMcpConfigPath = (agentDir = getAgentDir()) => join(agentDir, "mcp.json");

/**
 * @param {string} start
 * @param {(dir: string) => boolean} predicate
 * @returns {string | undefined}
 */
const walkUp = (start, predicate) => {
	let current = resolve(start);
	while (true) {
		if (predicate(current)) {
			return current;
		}
		const parent = dirname(current);
		if (parent === current) {
			return undefined;
		}
		current = parent;
	}
};

/**
 * @param {string} start
 * @param {string[]} args
 * @returns {string | undefined}
 */
const runGit = (start, args) => {
	try {
		return execFileSync("git", args, {
			cwd: resolve(start),
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return undefined;
	}
};

/**
 * @param {unknown} value
 * @returns {boolean | undefined}
 */
const getToggle = (value) => {
	const toggle = `${value ?? ""}`.trim().toLowerCase();
	if (ENV_TRUE.has(toggle)) {
		return true;
	}
	if (ENV_FALSE.has(toggle)) {
		return false;
	}
	return undefined;
};

/** @param {string} [start] */
const getGitTopLevel = (start = process.cwd()) => {
	const topLevel = runGit(start, ["rev-parse", "--show-toplevel"]);
	return topLevel ? normalizePath(topLevel) : undefined;
};

/** @param {string} [start] */
const getGitCommonDir = (start = process.cwd()) => {
	const commonDir = runGit(start, ["rev-parse", "--git-common-dir"]);
	return commonDir ? normalizePath(resolve(start, commonDir)) : undefined;
};

/** @param {string} [start] */
const getWorktreeRoots = (start = process.cwd()) => {
	const list = runGit(start, ["worktree", "list", "--porcelain"]);
	if (!list) {
		return [];
	}
	return uniqueSorted(
		list
			.split(/\r?\n/u)
			.filter((line) => line.startsWith("worktree "))
			.map((line) => line.slice("worktree ".length)),
	);
};

/**
 * @param {string} [start]
 * @returns {ProjectState}
 */
const getProjectState = (start = process.cwd()) => {
	const normalizedStart = normalizePath(start);
	const gitTopLevel = getGitTopLevel(normalizedStart);
	const projectRoot =
		gitTopLevel ||
		walkUp(normalizedStart, (dir) => existsSync(getMarkerPath(dir)) || existsSync(getLegacyMarkerPath(dir)) || existsSync(getProjectConfigPath(dir))) ||
		walkUp(normalizedStart, (dir) => {
			const piDir = join(dir, ".pi");
			return existsSync(piDir) && !isGlobalPiDirectory(piDir);
		}) ||
		normalizedStart;
	const worktreeRoots = getWorktreeRoots(normalizedStart);
	return {
		start: normalizedStart,
		projectRoot: normalizePath(projectRoot),
		repoId: getGitCommonDir(normalizedStart) || normalizePath(projectRoot),
		worktreeRoots: worktreeRoots.length > 0 ? uniqueSorted([projectRoot, ...worktreeRoots]) : [normalizePath(projectRoot)],
	};
};

/** @param {ProjectState} state */
const getMarkerRoots = (state) => uniqueSorted([state.projectRoot, ...state.worktreeRoots]);

/** @param {ProjectState} state */
const hasContextMarker = (state) => getMarkerRoots(state).some((root) => existsSync(getMarkerPath(root)));

/** @param {ProjectState} state */
const hasLegacyMarker = (state) => getMarkerRoots(state).some((root) => existsSync(getLegacyMarkerPath(root)));

/** @param {ProjectState} state */
const writeContextMarkers = (state) => {
	for (const root of getMarkerRoots(state)) {
		mkdirSync(dirname(getMarkerPath(root)), { recursive: true });
		writeFileSync(getMarkerPath(root), "\n");
	}
};

/** @param {ProjectState} state */
const clearContextMarkers = (state) => {
	for (const root of getMarkerRoots(state)) {
		rmSync(getMarkerPath(root), { force: true });
	}
};

/**
 * @param {string} path
 * @param {string} content
 */
const writeFileAtomically = (path, content) => {
	mkdirSync(dirname(path), { recursive: true });
	const tempPath = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
	/** @type {number | undefined} */
	let fileDescriptor;
	try {
		fileDescriptor = openSync(tempPath, "wx", 0o600);
		writeFileSync(fileDescriptor, content, "utf8");
		fsyncSync(fileDescriptor);
		closeSync(fileDescriptor);
		fileDescriptor = undefined;
		renameSync(tempPath, path);
		try {
			const directoryDescriptor = openSync(dirname(path), "r");
			try {
				fsyncSync(directoryDescriptor);
			} finally {
				closeSync(directoryDescriptor);
			}
		} catch {
			// Best effort: directory fsync is not available on every platform.
		}
	} catch (error) {
		if (fileDescriptor !== undefined) {
			closeSync(fileDescriptor);
		}
		rmSync(tempPath, { force: true });
		throw error;
	}
};

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * @param {string} [configPath]
 * @returns {{ $schema?: string; mcpServers: Record<string, unknown>; disabledServers: string[] }}
 */
const readMcpConfig = (configPath = getMcpConfigPath()) => {
	if (!existsSync(configPath)) {
		return { mcpServers: {}, disabledServers: [] };
	}
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(configPath, "utf8"));
	} catch (error) {
		throw new ConfigError(`Malformed MCP config at ${normalizePath(configPath)}. Fix or remove the file, then retry.`, error);
	}
	if (!isPlainObject(parsed)) {
		throw new ConfigError(`Malformed MCP config at ${normalizePath(configPath)}. Expected a JSON object.`);
	}
	return {
		$schema: typeof parsed.$schema === "string" ? parsed.$schema : undefined,
		mcpServers: isPlainObject(parsed.mcpServers) ? parsed.mcpServers : {},
		disabledServers: Array.isArray(parsed.disabledServers) ? parsed.disabledServers.filter((server) => typeof server === "string") : [],
	};
};

/**
 * @param {{ $schema?: string; mcpServers: Record<string, unknown>; disabledServers: string[] }} config
 * @param {string} [configPath]
 */
const writeMcpConfig = (config, configPath = getMcpConfigPath()) => {
	writeFileAtomically(
		configPath,
		JSON.stringify(
			{
				...(config.$schema ? { $schema: config.$schema } : {}),
				mcpServers: config.mcpServers ?? {},
				disabledServers: [...new Set(config.disabledServers)].sort(),
			},
			null,
			2,
		) + "\n",
	);
};

const getKnownMcpServers = () => {
	const config = readMcpConfig();
	return [...new Set([...KNOWN_MCP_SERVERS, ...Object.keys(config.mcpServers), ...config.disabledServers])].sort();
};

/** @param {string} server */
const expandMcpServerTargets = (server) => {
	const known = getKnownMcpServers();
	const matches = known.filter((entry) => entry === server || entry.startsWith(`${server}:`));
	return matches.length > 0 ? matches : [server];
};


/**
 * @param {string} name
 * @param {unknown} value
 * @param {string} configPath
 * @returns {Record<string, boolean>}
 */
const parseBooleanRecord = (name, value, configPath) => {
	if (value === undefined) {
		return {};
	}
	if (!isPlainObject(value)) {
		throw new ConfigError(`Malformed context policy at ${normalizePath(configPath)}. Expected "${name}" to be an object of boolean values.`);
	}
	/** @type {Record<string, boolean>} */
	const result = {};
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry !== "boolean") {
			throw new ConfigError(`Malformed context policy at ${normalizePath(configPath)}. Expected "${name}.${key}" to be boolean.`);
		}
		result[key] = entry;
	}
	return result;
};

/**
 * @param {unknown} value
 * @param {string} configPath
 * @param {"contextFiles" | "skills"} name
 * @returns {ContextFilePolicy | SkillPolicy}
 */
const parseResourcePolicy = (value, configPath, name) => {
	if (value === undefined) {
		return name === "skills" ? { default: true, sources: {}, names: {}, paths: {} } : { default: true, sources: {}, paths: {} };
	}
	if (!isPlainObject(value)) {
		throw new ConfigError(`Malformed context policy at ${normalizePath(configPath)}. Expected "${name}" to be an object.`);
	}
	const defaultValue = value.default;
	if (defaultValue !== undefined && typeof defaultValue !== "boolean") {
		throw new ConfigError(`Malformed context policy at ${normalizePath(configPath)}. Expected "${name}.default" to be boolean.`);
	}
	const sources = parseBooleanRecord(`${name}.sources`, value.sources, configPath);
	for (const source of Object.keys(sources)) {
		if (!SOURCE_NAMES.has(source)) {
			throw new ConfigError(`Malformed context policy at ${normalizePath(configPath)}. Unknown source "${source}" in "${name}.sources".`);
		}
	}
	const paths = parseBooleanRecord(`${name}.paths`, value.paths, configPath);
	if (name === "skills") {
		return {
			default: defaultValue,
			sources,
			names: parseBooleanRecord(`${name}.names`, value.names, configPath),
			paths,
		};
	}
	return { default: defaultValue, sources, paths };
};

/**
 * @param {unknown} value
 * @param {string} configPath
 * @returns {McpPolicy}
 */
const parseMcpPolicy = (value, configPath) => {
	if (value === undefined) {
		return { default: true, servers: {}, tools: {} };
	}
	if (!isPlainObject(value)) {
		throw new ConfigError(`Malformed context policy at ${normalizePath(configPath)}. Expected "mcp" to be an object.`);
	}
	const defaultValue = value.default;
	if (defaultValue !== undefined && typeof defaultValue !== "boolean") {
		throw new ConfigError(`Malformed context policy at ${normalizePath(configPath)}. Expected "mcp.default" to be boolean.`);
	}
	return {
		default: defaultValue,
		servers: parseBooleanRecord("mcp.servers", value.servers, configPath),
		tools: parseBooleanRecord("mcp.tools", value.tools, configPath),
	};
};

/**
 * @param {unknown} raw
 * @param {string} configPath
 * @returns {ContextPolicy}
 */
const parsePolicyObject = (raw, configPath) => {
	if (!isPlainObject(raw)) {
		throw new ConfigError(`Malformed context policy at ${normalizePath(configPath)}. Expected a JSON object.`);
	}
	const enabled = raw.enabled;
	if (enabled !== undefined && typeof enabled !== "boolean") {
		throw new ConfigError(`Malformed context policy at ${normalizePath(configPath)}. Expected "enabled" to be boolean.`);
	}
	return {
		enabled,
		contextFiles: /** @type {ContextFilePolicy} */ (parseResourcePolicy(raw.contextFiles, configPath, "contextFiles")),
		skills: /** @type {SkillPolicy} */ (parseResourcePolicy(raw.skills, configPath, "skills")),
		mcp: parseMcpPolicy(raw.mcp, configPath),
	};
};

/**
 * @param {string} rawJson
 * @param {string} configPath
 * @returns {ContextPolicy}
 */
const parsePolicyJson = (rawJson, configPath) => {
	let raw;
	try {
		raw = JSON.parse(rawJson);
	} catch (error) {
		throw new ConfigError(`Malformed context policy at ${normalizePath(configPath)}. Fix or remove the file, then retry.`, error);
	}
	return parsePolicyObject(raw, configPath);
};

/**
 * @param {string} configPath
 * @returns {ContextPolicy | undefined}
 */
const readPolicyFile = (configPath) => {
	if (!existsSync(configPath)) {
		return undefined;
	}
	return parsePolicyJson(readFileSync(configPath, "utf8"), configPath);
};

/**
 * @param {string} configPath
 * @returns {ContextPolicy | undefined}
 */
const readSettingsPolicy = (configPath) => {
	if (!existsSync(configPath)) {
		return undefined;
	}
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(configPath, "utf8"));
	} catch (error) {
		throw new ConfigError(`Malformed settings file at ${normalizePath(configPath)}. Fix or remove the file, then retry.`, error);
	}
	if (!isPlainObject(parsed) || parsed.contextPolicy === undefined) {
		return undefined;
	}
	return parsePolicyObject(parsed.contextPolicy, configPath);
};

/**
 * @param {ContextPolicy | undefined} base
 * @param {ContextPolicy | undefined} override
 * @returns {ContextPolicy}
 */
const mergePolicies = (base, override) => {
	const left = base ?? emptyPolicy();
	const right = override ?? {};
	return {
		enabled: right.enabled ?? left.enabled,
		contextFiles: {
			default: right.contextFiles?.default ?? left.contextFiles?.default ?? true,
			sources: { ...(left.contextFiles?.sources ?? {}), ...(right.contextFiles?.sources ?? {}) },
			paths: { ...(left.contextFiles?.paths ?? {}), ...(right.contextFiles?.paths ?? {}) },
		},
		skills: {
			default: right.skills?.default ?? left.skills?.default ?? true,
			sources: { ...(left.skills?.sources ?? {}), ...(right.skills?.sources ?? {}) },
			names: { ...(left.skills?.names ?? {}), ...(right.skills?.names ?? {}) },
			paths: { ...(left.skills?.paths ?? {}), ...(right.skills?.paths ?? {}) },
		},
		mcp: {
			default: right.mcp?.default ?? left.mcp?.default ?? true,
			servers: { ...(left.mcp?.servers ?? {}), ...(right.mcp?.servers ?? {}) },
			tools: { ...(left.mcp?.tools ?? {}), ...(right.mcp?.tools ?? {}) },
		},
	};
};

/**
 * @param {ContextPolicy} policy
 * @param {string} [agentDir]
 * @returns {ContextPolicy}
 */
const withLegacyLocalOnlyDefaults = (policy, agentDir = getAgentDir()) => {
	const paths = Object.fromEntries(getGlobalContextPaths(agentDir).map((path) => [normalizePath(path), false]));
	return mergePolicies(
		{
			enabled: true,
			contextFiles: { default: true, sources: {}, paths },
			skills: { default: true, sources: {}, names: {}, paths: {} },
			mcp: { default: true, servers: {}, tools: {} },
		},
		policy,
	);
};

/**
 * @param {string} [start]
 * @returns {{ state: ProjectState; policy: ContextPolicy; mode: Mode }}
 */
export function getResolvedPolicy(start = process.cwd()) {
	const state = getProjectState(start);
	let policy = emptyPolicy();
	let modeSource = /** @type {Mode["source"]} */ ("default");
	let legacyLocalOnly = false;
	const globalPolicy = readPolicyFile(getGlobalConfigPath());
	if (globalPolicy) {
		policy = mergePolicies(policy, globalPolicy);
		modeSource = "global-config";
	}
	const settingsPolicy = readSettingsPolicy(getProjectSettingsPath(state.projectRoot));
	if (settingsPolicy) {
		policy = mergePolicies(policy, settingsPolicy);
		modeSource = "settings";
	}
	const projectPolicy = readPolicyFile(getProjectConfigPath(state.projectRoot));
	if (projectPolicy) {
		policy = mergePolicies(policy, projectPolicy);
		modeSource = "project-config";
	}
	const hasExplicitLocalEnabled = settingsPolicy?.enabled !== undefined || projectPolicy?.enabled !== undefined;
	if (hasLegacyMarker(state) && !projectPolicy && !settingsPolicy) {
		policy = withLegacyLocalOnlyDefaults(policy);
		legacyLocalOnly = true;
		modeSource = "legacy-marker";
	}
	if (hasContextMarker(state) && !hasExplicitLocalEnabled) {
		policy.enabled = true;
		modeSource = "context-marker";
	}
	const legacyConfig = readLegacyConfig(state, getLegacyGlobalConfigPath());
	if (legacyConfig) {
		policy = withLegacyLocalOnlyDefaults(policy);
		legacyLocalOnly = true;
		modeSource = "global-config";
	}
	const contextEnv = getToggle(process.env[ENV_POLICY]);
	const legacyEnv = getToggle(process.env[ENV_LEGACY]);
	/** @type {boolean | undefined} */
	let envOverride;
	if (legacyEnv !== undefined) {
		policy = withLegacyLocalOnlyDefaults(policy);
		policy.enabled = legacyEnv;
		legacyLocalOnly = legacyEnv;
		modeSource = "env";
		envOverride = legacyEnv;
	}
	if (contextEnv !== undefined) {
		policy.enabled = contextEnv;
		if (!contextEnv) {
			legacyLocalOnly = false;
		}
		modeSource = "env";
		envOverride = contextEnv;
	}
	const enabled =
		envOverride !== undefined
			? envOverride
			: policy.enabled === true || modeSource === "context-marker" || modeSource === "legacy-marker" || legacyLocalOnly;
	return { state, policy, mode: { enabled, source: modeSource, legacyLocalOnly } };
}

/**
 * @param {ProjectState} state
 * @param {string} configPath
 */
const readLegacyConfig = (state, configPath) => {
	if (!existsSync(configPath)) {
		return false;
	}
	try {
		const raw = JSON.parse(readFileSync(configPath, "utf8"));
		const projects = Array.isArray(raw.projects) ? raw.projects.map(normalizePath) : [];
		const repositories = Array.isArray(raw.repositories) ? raw.repositories.map(normalizePath) : [];
		return repositories.includes(state.repoId) || projects.includes(state.projectRoot) || state.worktreeRoots.some((root) => projects.includes(root));
	} catch {
		return false;
	}
};

/**
 * @param {string} path
 * @returns {string[]}
 */
const pathSegments = (path) => normalizePath(path).split("/").filter(Boolean);

/**
 * @param {string} path
 * @param {{ cwd?: string; projectRoot?: string; agentDir?: string; sourceInfo?: { scope?: string; origin?: string; source?: string } }} options
 * @returns {SourceName[]}
 */
export function classifyPathSources(path, options = {}) {
	const normalizedPath = normalizePath(path);
	const segments = new Set(pathSegments(normalizedPath));
	/** @type {Set<SourceName>} */
	const sources = new Set();
	const agentDir = options.agentDir ?? getAgentDir();
	const projectRoot = options.projectRoot ?? getProjectState(options.cwd ?? process.cwd()).projectRoot;
	const sourceInfo = options.sourceInfo;
	if (isUnderPath(normalizedPath, agentDir) || segments.has(".pi") || segments.has(".omp")) {
		sources.add("pi");
	}
	if (segments.has(".claude")) {
		sources.add("claude");
	}
	if (segments.has(".codex")) {
		sources.add("codex");
	}
	if (segments.has(".agents") || basename(normalizedPath) === "AGENTS.md") {
		sources.add("agents");
	}
	if (sourceInfo?.origin === "package" || sourceInfo?.source?.startsWith("package:") || segments.has("node_modules")) {
		sources.add("package");
	}
	if (sourceInfo?.scope === "project" || isUnderPath(normalizedPath, projectRoot)) {
		sources.add("project");
	}
	if (sourceInfo?.scope === "user") {
		if (!sources.has("pi") && !sources.has("claude") && !sources.has("codex") && !sources.has("agents")) {
			sources.add("other");
		}
	}
	if (sources.size === 0) {
		sources.add("other");
	}
	return [...sources].sort();
}

/**
 * @param {boolean | undefined} defaultValue
 * @param {SourceSwitches | undefined} sources
 * @param {SourceName[]} labels
 */
const decideBySources = (defaultValue, sources, labels) => {
	let hasExplicitAllow = false;
	for (const label of labels) {
		const value = sources?.[label];
		if (value === false) {
			return false;
		}
		if (value === true) {
			hasExplicitAllow = true;
		}
	}
	if (hasExplicitAllow) {
		return true;
	}
	return defaultValue ?? true;
};

/**
 * @param {ContextFile} file
 * @param {ContextPolicy} policy
 * @param {{ cwd?: string; projectRoot?: string; agentDir?: string }} options
 */
export function shouldKeepContextFile(file, policy, options = {}) {
	const pathDecision = policy.contextFiles?.paths?.[normalizePath(file.path)];
	if (pathDecision !== undefined) {
		return pathDecision;
	}
	const labels = classifyPathSources(file.path, options);
	return decideBySources(policy.contextFiles?.default, policy.contextFiles?.sources, labels);
}

/**
 * @param {Skill} skill
 * @param {ContextPolicy} policy
 * @param {{ cwd?: string; projectRoot?: string; agentDir?: string }} options
 */
export function shouldKeepSkill(skill, policy, options = {}) {
	const nameDecision = policy.skills?.names?.[skill.name];
	if (nameDecision !== undefined) {
		return nameDecision;
	}
	const pathDecision = policy.skills?.paths?.[normalizePath(skill.filePath)];
	if (pathDecision !== undefined) {
		return pathDecision;
	}
	const labels = classifyPathSources(skill.filePath, { ...options, sourceInfo: skill.sourceInfo });
	return decideBySources(policy.skills?.default, policy.skills?.sources, labels);
}

/** @param {string | undefined} name */
const isMcpToolName = (name) => typeof name === "string" && name.startsWith("mcp__");

/**
 * @param {string} name
 * @param {string} server
 */
const matchesMcpServer = (name, server) => {
	const normalized = server.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
	return name === `mcp__${server}` || name.startsWith(`mcp__${server}_`) || name === `mcp__${normalized}` || name.startsWith(`mcp__${normalized}_`);
};

/**
 * @param {string | undefined} name
 * @param {ContextPolicy} policy
 */
export function shouldKeepMcpToolName(name, policy) {
	if (!isMcpToolName(name)) {
		return true;
	}
	const exactDecision = policy.mcp?.tools?.[name];
	if (exactDecision !== undefined) {
		return exactDecision;
	}
	for (const [server, decision] of Object.entries(policy.mcp?.servers ?? {})) {
		if (matchesMcpServer(name, server)) {
			return decision;
		}
	}
	return policy.mcp?.default ?? true;
}

/** @param {unknown} tool */
const getProviderToolName = (tool) => {
	if (!isPlainObject(tool)) {
		return undefined;
	}
	if (typeof tool.name === "string") {
		return tool.name;
	}
	if (isPlainObject(tool.function) && typeof tool.function.name === "string") {
		return tool.function.name;
	}
	return undefined;
};

/**
 * @param {unknown} payload
 * @param {ContextPolicy} policy
 * @returns {unknown}
 */
export function filterMcpToolsFromProviderPayload(payload, policy) {
	if (!isPlainObject(payload) || !Array.isArray(payload.tools)) {
		return payload;
	}
	const filteredTools = payload.tools.filter((tool) => shouldKeepMcpToolName(getProviderToolName(tool), policy));
	if (filteredTools.length === payload.tools.length) {
		return payload;
	}
	return { ...payload, tools: filteredTools };
}

/**
 * @param {string} prompt
 * @param {ContextPolicy} policy
 */
const rewriteAvailableToolsSection = (prompt, policy) => {
	const header = "\nAvailable tools:\n";
	const sectionStart = prompt.indexOf(header);
	if (sectionStart === -1) {
		return prompt;
	}
	const toolsStart = sectionStart + header.length;
	const sectionEnd = prompt.indexOf("\n\nIn addition to the tools above", toolsStart);
	if (sectionEnd === -1) {
		return prompt;
	}
	const lines = prompt.slice(toolsStart, sectionEnd).split("\n");
	const keptLines = lines.filter((line) => {
		const match = line.match(/^- ([^:]+):/u);
		return !match || shouldKeepMcpToolName(match[1], policy);
	});
	if (keptLines.length === lines.length) {
		return prompt;
	}
	return `${prompt.slice(0, toolsStart)}${keptLines.length > 0 ? keptLines.join("\n") : "(none)"}${prompt.slice(sectionEnd)}`;
};

/** @param {string} str */
const escapeXml = (str) =>
	str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/\"/g, "&quot;")
		.replace(/'/g, "&apos;");

/** @param {Skill[]} skills */
const formatSkillsForPrompt = (skills) => {
	const visibleSkills = skills.filter((skill) => !skill.disableModelInvocation);
	if (visibleSkills.length === 0) {
		return "";
	}
	const lines = [
		SKILLS_HEADER,
		"Use the read tool to load a skill's file when the task matches its description.",
		"When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
		"",
		AVAILABLE_SKILLS_START,
	];
	for (const skill of visibleSkills) {
		lines.push("  <skill>");
		lines.push(`    <name>${escapeXml(skill.name)}</name>`);
		lines.push(`    <description>${escapeXml(skill.description)}</description>`);
		lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
		lines.push("  </skill>");
	}
	lines.push(AVAILABLE_SKILLS_END);
	return lines.join("\n");
};

/** @param {ContextFile[]} files */
const formatProjectContextXml = (files) => {
	if (files.length === 0) {
		return "";
	}
	let prompt = `\n\n${PROJECT_CONTEXT_XML_PREFIX}`;
	for (const { path, content } of files) {
		prompt += `<project_instructions path="${path}">\n${content}\n</project_instructions>\n\n`;
	}
	prompt += `${PROJECT_CONTEXT_XML_END}\n`;
	return prompt;
};

/**
 * @param {string} prompt
 * @param {ContextFile[]} keptFiles
 */
const replaceXmlProjectContext = (prompt, keptFiles) => {
	const contextTagStart = prompt.lastIndexOf(PROJECT_CONTEXT_XML_START);
	if (contextTagStart === -1) {
		return prompt;
	}
	const contextTagEnd = prompt.indexOf(PROJECT_CONTEXT_XML_END, contextTagStart);
	if (contextTagEnd === -1) {
		return prompt;
	}
	const sectionEnd = contextTagEnd + PROJECT_CONTEXT_XML_END.length;
	if (keptFiles.length === 0) {
		const prefix = prompt.slice(0, contextTagStart).replace(/\n\n$/u, "\n");
		return `${prefix}${prompt.slice(sectionEnd)}`;
	}
	const prefix = prompt.slice(0, contextTagStart).replace(/\n\n$/u, "");
	const suffix = prompt.slice(sectionEnd).replace(/^\n/u, "");
	return `${prefix}${formatProjectContextXml(keptFiles)}${suffix}`;
};

/**
 * @param {string} prompt
 * @param {Set<string>} removedPathKeys
 */
const stripMarkdownContext = (prompt, removedPathKeys) => {
	const sectionStart = prompt.lastIndexOf(PROJECT_CONTEXT_HEADER);
	if (sectionStart === -1) {
		return prompt;
	}
	const contextStart = sectionStart + PROJECT_CONTEXT_HEADER.length;
	const candidates = [prompt.indexOf(SKILLS_HEADER, contextStart), prompt.indexOf(DATE_HEADER, contextStart)].filter((index) => index !== -1);
	const sectionEnd = candidates.length > 0 ? Math.min(...candidates) : prompt.length;
	const contextSection = prompt.slice(contextStart, sectionEnd);
	const matches = [...contextSection.matchAll(CONTEXT_MARKDOWN_BLOCK_HEADER)];
	if (matches.length === 0) {
		return prompt;
	}
	/** @type {string[]} */
	const keptBlocks = [];
	for (let index = 0; index < matches.length; index += 1) {
		const match = matches[index];
		const path = match[1];
		const start = match.index ?? 0;
		const end = index + 1 < matches.length ? matches[index + 1].index ?? contextSection.length : contextSection.length;
		if (!removedPathKeys.has(normalizePath(path))) {
			keptBlocks.push(contextSection.slice(start, end));
		}
	}
	const prefix = prompt.slice(0, sectionStart);
	const suffix = prompt.slice(sectionEnd);
	if (keptBlocks.length === 0) {
		return `${prefix}${suffix}`;
	}
	return `${prefix}${PROJECT_CONTEXT_HEADER}${keptBlocks.join("")}${suffix}`;
};

/**
 * @param {string} prompt
 * @returns {ContextFile[]}
 */
const extractXmlContextFilesFromPrompt = (prompt) => {
	const contextTagStart = prompt.lastIndexOf(PROJECT_CONTEXT_XML_START);
	if (contextTagStart === -1) {
		return [];
	}
	const contextTagEnd = prompt.indexOf(PROJECT_CONTEXT_XML_END, contextTagStart);
	if (contextTagEnd === -1) {
		return [];
	}
	const contextSection = prompt.slice(contextTagStart, contextTagEnd + PROJECT_CONTEXT_XML_END.length);
	return [...contextSection.matchAll(CONTEXT_XML_BLOCK)].map((match) => ({
		path: unescapeXml(match[1]),
		content: unescapeXml(match[2] ?? ""),
	}));
};

/**
 * @param {string} prompt
 * @returns {ContextFile[]}
 */
const extractMarkdownContextFilesFromPrompt = (prompt) => {
	const sectionStart = prompt.lastIndexOf(PROJECT_CONTEXT_HEADER);
	if (sectionStart === -1) {
		return [];
	}
	const contextStart = sectionStart + PROJECT_CONTEXT_HEADER.length;
	const candidates = [prompt.indexOf(SKILLS_HEADER, contextStart), prompt.indexOf(DATE_HEADER, contextStart)].filter((index) => index !== -1);
	const sectionEnd = candidates.length > 0 ? Math.min(...candidates) : prompt.length;
	const contextSection = prompt.slice(contextStart, sectionEnd);
	const matches = [...contextSection.matchAll(CONTEXT_MARKDOWN_BLOCK_HEADER)];
	if (matches.length === 0) {
		return [];
	}
	return matches.map((match, index) => {
		const start = (match.index ?? 0) + match[0].length;
		const end = index + 1 < matches.length ? matches[index + 1].index ?? contextSection.length : contextSection.length;
		return {
			path: match[1],
			content: contextSection.slice(start, end).replace(/\n+$/u, ""),
		};
	});
};

/**
 * @param {string} prompt
 * @returns {ContextFile[]}
 */
const extractContextFilesFromPrompt = (prompt) => {
	const xmlFiles = extractXmlContextFilesFromPrompt(prompt);
	return xmlFiles.length > 0 ? xmlFiles : extractMarkdownContextFilesFromPrompt(prompt);
};

/**
 * @param {string} prompt
 * @param {ContextFile[]} originalFiles
 * @param {ContextFile[]} keptFiles
 */
const rewriteContextSection = (prompt, originalFiles, keptFiles) => {
	if (originalFiles.length === keptFiles.length) {
		return prompt;
	}
	if (prompt.lastIndexOf(PROJECT_CONTEXT_XML_START) !== -1) {
		return replaceXmlProjectContext(prompt, keptFiles);
	}
	const keptKeys = new Set(keptFiles.map((file) => normalizePath(file.path)));
	const removedKeys = new Set(originalFiles.filter((file) => !keptKeys.has(normalizePath(file.path))).map((file) => normalizePath(file.path)));
	return stripMarkdownContext(prompt, removedKeys);
};

const stripXmlContextByRemovedPaths = (prompt, removedPathKeys) => {
	const contextTagStart = prompt.lastIndexOf(PROJECT_CONTEXT_XML_START);
	if (contextTagStart === -1) {
		return prompt;
	}
	const contextTagEnd = prompt.indexOf(PROJECT_CONTEXT_XML_END, contextTagStart);
	if (contextTagEnd === -1) {
		return prompt;
	}
	const sectionEnd = contextTagEnd + PROJECT_CONTEXT_XML_END.length;
	const contextSection = prompt.slice(contextTagStart, sectionEnd);
	const blocks = [...contextSection.matchAll(CONTEXT_XML_BLOCK)];
	if (blocks.length === 0) {
		return prompt;
	}
	const keptBlocks = [];
	for (const block of blocks) {
		const path = unescapeXml(block[1]);
		if (!removedPathKeys.has(normalizePath(path))) {
			keptBlocks.push(block[0].endsWith("\n\n") ? block[0] : `${block[0]}\n`);
		}
	}
	const prefix = prompt.slice(0, contextTagStart).replace(/\n\n$/u, keptBlocks.length === 0 ? "\n" : "");
	const suffix = prompt.slice(sectionEnd);
	if (keptBlocks.length === 0) {
		return `${prefix}${suffix}`;
	}
	return `${prefix}${PROJECT_CONTEXT_XML_PREFIX}${keptBlocks.join("\n")}${PROJECT_CONTEXT_XML_END}${suffix}`;
};

const rewriteContextSectionFromPolicyPaths = (prompt, policy) => {
	const removedPathKeys = new Set(
		Object.entries(policy.contextFiles?.paths ?? {})
			.filter(([, keep]) => !keep)
			.map(([path]) => normalizePath(path)),
	);
	if (removedPathKeys.size === 0) {
		return prompt;
	}
	const xmlPrompt = stripXmlContextByRemovedPaths(prompt, removedPathKeys);
	return stripMarkdownContext(xmlPrompt, removedPathKeys);
};

const unescapeXml = (str) =>
	str
		.replace(/&apos;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&gt;/g, ">")
		.replace(/&lt;/g, "<")
		.replace(/&amp;/g, "&");

const shouldKeepPromptSkill = (name, location, policy, options) => {
	const nameDecision = policy.skills?.names?.[name];
	if (nameDecision !== undefined) {
		return nameDecision;
	}
	const pathDecision = policy.skills?.paths?.[normalizePath(location)];
	if (pathDecision !== undefined) {
		return pathDecision;
	}
	const labels = classifyPathSources(location, options);
	return decideBySources(policy.skills?.default, policy.skills?.sources, labels);
};

const rewriteSkillsSectionFromPrompt = (prompt, policy, options) => {
	const sectionStart = prompt.indexOf(SKILLS_HEADER);
	if (sectionStart === -1) {
		return prompt;
	}
	const skillsEnd = prompt.indexOf(AVAILABLE_SKILLS_END, sectionStart);
	if (skillsEnd === -1) {
		return prompt;
	}
	const sectionEnd = skillsEnd + AVAILABLE_SKILLS_END.length;
	const section = prompt.slice(sectionStart, sectionEnd);
	const blocks = [...section.matchAll(/\s*<skill>\n[\s\S]*?<\/skill>/gu)];
	if (blocks.length === 0) {
		return prompt;
	}
	const keptBlocks = [];
	for (const block of blocks) {
		const text = block[0];
		const name = unescapeXml(text.match(/<name>([\s\S]*?)<\/name>/u)?.[1] ?? "");
		const location = unescapeXml(text.match(/<location>([\s\S]*?)<\/location>/u)?.[1] ?? "");
		if (!location || shouldKeepPromptSkill(name, location, policy, options)) {
			keptBlocks.push(text.trimStart());
		}
	}
	if (keptBlocks.length === blocks.length) {
		return prompt;
	}
	if (keptBlocks.length === 0) {
		return `${prompt.slice(0, sectionStart)}${prompt.slice(sectionEnd)}`;
	}
	const prefix = section.slice(0, section.indexOf(AVAILABLE_SKILLS_START) + AVAILABLE_SKILLS_START.length);
	return `${prompt.slice(0, sectionStart)}${prefix}\n${keptBlocks.join("\n")}\n${AVAILABLE_SKILLS_END}${prompt.slice(sectionEnd)}`;
};

/**
 * @param {string} prompt
 * @param {Skill[]} keptSkills
 */
const rewriteSkillsSection = (prompt, keptSkills) => {
	const sectionStart = prompt.indexOf(SKILLS_HEADER);
	if (sectionStart === -1) {
		return prompt;
	}
	const skillsEnd = prompt.indexOf(AVAILABLE_SKILLS_END, sectionStart);
	if (skillsEnd === -1) {
		return prompt;
	}
	const sectionEnd = skillsEnd + AVAILABLE_SKILLS_END.length;
	return `${prompt.slice(0, sectionStart)}${formatSkillsForPrompt(keptSkills)}${prompt.slice(sectionEnd)}`;
};

/**
 * @param {string} prompt
 * @returns {string[]}
 */
export function listContextInstructionPaths(prompt) {
	const contextTagStart = prompt.lastIndexOf(PROJECT_CONTEXT_XML_START);
	if (contextTagStart === -1) {
		return [];
	}
	const contextTagEnd = prompt.indexOf(PROJECT_CONTEXT_XML_END, contextTagStart);
	if (contextTagEnd === -1) {
		return [];
	}
	const contextSection = prompt.slice(contextTagStart, contextTagEnd + PROJECT_CONTEXT_XML_END.length);
	return [...contextSection.matchAll(CONTEXT_XML_BLOCK)].map((match) => unescapeXml(match[1]));
}

/**
 * @param {string} prompt
 * @param {ContextPolicy} policy
 * @param {BuildSystemPromptOptions} options
 * @returns {ApplyPolicyResult}
 */
export function applyContextPolicy(prompt, policy, options = {}) {
	const providedContextFiles = options.contextFiles ?? [];
	const contextFiles = providedContextFiles.length > 0 ? providedContextFiles : extractContextFilesFromPrompt(prompt);
	const skills = options.skills ?? [];
	const cwd = options.cwd ?? process.cwd();
	const state = getProjectState(cwd);
	const commonOptions = { cwd, projectRoot: state.projectRoot, agentDir: getAgentDir() };
	const keptContextFiles = contextFiles.filter((file) => shouldKeepContextFile(file, policy, commonOptions));
	const keptSkills = skills.filter((skill) => shouldKeepSkill(skill, policy, commonOptions));
	let nextPrompt = contextFiles.length > 0 ? rewriteContextSection(prompt, contextFiles, keptContextFiles) : rewriteContextSectionFromPolicyPaths(prompt, policy);
	if (skills.length > 0) {
		if (skills.length !== keptSkills.length) {
			nextPrompt = rewriteSkillsSection(nextPrompt, keptSkills);
		}
	} else {
		nextPrompt = rewriteSkillsSectionFromPrompt(nextPrompt, policy, commonOptions);
	}
	nextPrompt = rewriteAvailableToolsSection(nextPrompt, policy);
	const keptContextKeys = new Set(keptContextFiles.map((file) => normalizePath(file.path)));
	const keptSkillNames = new Set(keptSkills.map((skill) => skill.name));
	return {
		prompt: nextPrompt,
		removedContextFiles: contextFiles.filter((file) => !keptContextKeys.has(normalizePath(file.path))).map((file) => file.path),
		removedSkills: skills.filter((skill) => !keptSkillNames.has(skill.name)).map((skill) => skill.name),
	};
}

/**
 * @param {ContextPolicy} policy
 * @param {string} path
 */
const writeProjectPolicy = (policy, path) => {
	writeFileAtomically(
		path,
		JSON.stringify(
			{
				enabled: policy.enabled ?? false,
				contextFiles: {
					default: policy.contextFiles?.default ?? true,
					sources: policy.contextFiles?.sources ?? {},
					paths: policy.contextFiles?.paths ?? {},
				},
				skills: {
					default: policy.skills?.default ?? true,
					sources: policy.skills?.sources ?? {},
					names: policy.skills?.names ?? {},
					paths: policy.skills?.paths ?? {},
				},
				mcp: {
					default: policy.mcp?.default ?? true,
					servers: policy.mcp?.servers ?? {},
					tools: policy.mcp?.tools ?? {},
				},
			},
			null,
			2,
		) + "\n",
	);
};

/** @param {boolean | undefined} value */
const keepDrop = (value) => (value ? "keep" : "drop");

/**
 * @param {boolean | undefined} value
 * @param {boolean | undefined} defaultValue
 */
const formatDecision = (value, defaultValue) => (value === undefined ? `default(${keepDrop(defaultValue ?? true)})` : keepDrop(value));

/**
 * @param {Record<string, boolean> | undefined} entries
 * @param {string} emptyLabel
 */
const formatOverrides = (entries, emptyLabel) => {
	const pairs = Object.entries(entries ?? {}).sort(([left], [right]) => left.localeCompare(right));
	if (pairs.length === 0) {
		return `  ${emptyLabel}`;
	}
	return pairs.map(([key, value]) => `  ${keepDrop(value).padEnd(4)} ${key}`).join("\n");
};

/**
 * @param {{ mode: Mode; policy: ContextPolicy; state: ProjectState }} input
 * @returns {string}
 */
export const formatStatus = ({ mode, policy, state }) => {
	const contextDefault = policy.contextFiles?.default ?? true;
	const skillDefault = policy.skills?.default ?? true;
	const sourceRows = [...SOURCE_NAMES]
		.sort()
		.map(
			(source) =>
				`  ${source.padEnd(7)} context=${formatDecision(policy.contextFiles?.sources?.[source], contextDefault).padEnd(13)} skills=${formatDecision(policy.skills?.sources?.[source], skillDefault)}`,
		)
		.join("\n");
	return [
		"Context Policy",
		`Enabled: ${mode.enabled ? "yes" : "no"} (${mode.source}${mode.legacyLocalOnly ? ", legacy local-only active" : ""})`,
		`Project: ${state.projectRoot}`,
		"",
		"Sources (set any source to keep/drop for context files, skills, or both):",
		sourceRows,
		"",
		"Exact context files:",
		formatOverrides(policy.contextFiles?.paths, "none"),
		"",
		"Skill names:",
		formatOverrides(policy.skills?.names, "none"),
		"",
		"Skill paths:",
		formatOverrides(policy.skills?.paths, "none"),
		"",
		`MCP tools: ${formatDecision(policy.mcp?.default, true)}`,
		"MCP servers:",
		formatOverrides(policy.mcp?.servers, "none"),
		"",
		"MCP tool names:",
		formatOverrides(policy.mcp?.tools, "none"),
		"",
		"Use /context-policy options to see commands and examples.",
	].join("\n");
};

/**
 * @param {string} rawValue
 * @returns {boolean | undefined}
 */
const parseCommandToggle = (rawValue) => getToggle(rawValue);

/**
 * @param {string} input
 * @returns {input is SourceName}
 */
const isSourceName = (input) => SOURCE_NAMES.has(input);

/**
 * @param {string} raw
 */
const normalizeCommandPath = (raw) => normalizePath(raw);

/**
 * @param {string} message
 */
const usage = (message = "") =>
	[
		message,
		"Context Policy commands",
		"",
		"Show:",
		"  /context-policy              show status plus options",
		"  /context-policy status       show effective policy",
		"  /context-policy options      show commands and examples",
		"",
		"Enable/disable:",
		"  /context-policy on",
		"  /context-policy off",
		"",
		"Source controls:",
		"  /context-policy source <source|all> <on|off> [context|skills|both]",
		"  /context-policy default <on|off> [context|skills|both]",
		"",
		"Individual overrides:",
		"  /context-policy md <path> <on|off>",
		"  /context-policy skill <name> <on|off>",
		"  /context-policy skill-path <path> <on|off>",
		"", 
		"MCP controls:",
		"  /context-policy mcp <on|off>",
		"  /context-policy mcp-disable-all",
		"  /context-policy mcp-enable-server <server-name>",
		"  /context-policy mcp-disable-server <server-name>",
		"  /context-policy mcp-server <server-prefix> <on|off>",
		"  /context-policy mcp-tool <tool-name> <on|off>",
		"",
		"Sources: pi, claude, codex, agents, project, package, other, all",
		"Targets: context, skills, both",
		"",
		"Examples:",
		"  /context-policy source claude off both",
		"  /context-policy source codex off skills",
		"  /context-policy source pi on context",
		"  /context-policy default off skills",
		"  /context-policy mcp off",
		"  /context-policy mcp-disable-all",
		"  /context-policy mcp-enable-server brightdata",
		"  /context-policy mcp-server cloudflare on",
		"  /context-policy skill vercel:nextjs on",
		"  /context-policy md /home/jj/.codex/AGENTS.md off",
		"",
		"Config files:",
		"  Project JSON: .pi/context-policy.json",
		"  Project settings: .pi/settings.json key `contextPolicy`",
		"  Global JSON: $PI_CODING_AGENT_DIR/context-policy.json",
		"",
		"/local-agents-only on|off|status is kept as a compatibility alias.",
	]
		.filter(Boolean)
		.join("\n");

const ACTION_COMPLETIONS = [
	{ value: "status", label: "status", description: "Show the effective policy" },
	{ value: "options", label: "options", description: "Show commands and examples" },
	{ value: "on", label: "on", description: "Enable policy for this project" },
	{ value: "off", label: "off", description: "Disable policy for this project" },
	{ value: "source", label: "source", description: "Set source policy for context files or skills" },
	{ value: "default", label: "default", description: "Set default keep/drop behavior" },
	{ value: "md", label: "md", description: "Set an exact context-file override" },
	{ value: "skill", label: "skill", description: "Set an exact skill-name override" },
	{ value: "skill-path", label: "skill-path", description: "Set an exact skill-path override" },
	{ value: "mcp", label: "mcp", description: "Set default MCP tool behavior" },
	{ value: "mcp-disable-all", label: "mcp-disable-all", description: "Disable known MCP servers at startup" },
	{ value: "mcp-enable-server", label: "mcp-enable-server", description: "Enable a known MCP server at startup" },
	{ value: "mcp-disable-server", label: "mcp-disable-server", description: "Disable a known MCP server at startup" },
	{ value: "mcp-server", label: "mcp-server", description: "Set prompt policy for an MCP server prefix" },
	{ value: "mcp-tool", label: "mcp-tool", description: "Set prompt policy for one MCP tool name" },
	{ value: "settings", label: "settings", description: "Show settings-file location" },
];
const TOGGLE_COMPLETIONS = [
	{ value: "on", label: "on", description: "Keep or enable" },
	{ value: "off", label: "off", description: "Drop or disable" },
];
const TARGET_COMPLETIONS = [
	{ value: "both", label: "both", description: "Apply to context files and skills" },
	{ value: "context", label: "context", description: "Apply to context files only" },
	{ value: "skills", label: "skills", description: "Apply to skills only" },
];

const getSourceCompletions = () =>
	[...SOURCE_NAMES, "all"].sort().map((source) => ({
		value: source,
		label: source,
		description: source === "all" ? "All source classes" : `The ${source} source class`,
	}));

const getMcpServerCompletions = () => {
	try {
		const known = getKnownMcpServers();
		const prefixes = known.flatMap((server) => {
			const separator = server.indexOf(":");
			return separator === -1 ? [] : [server.slice(0, separator)];
		});
		return [...new Set([...known, ...prefixes])].sort().map((server) => ({
			value: server,
			label: server,
			description: "Known MCP server or provider prefix",
		}));
	} catch {
		return KNOWN_MCP_SERVERS.map((server) => ({
			value: server,
			label: server,
			description: "Known MCP server",
		}));
	}
};

/** @param {string} argumentPrefix */
const getCompletionState = (argumentPrefix) => {
	const trimmed = argumentPrefix.trim();
	const parts = trimmed.length === 0 ? [] : trimmed.split(/\s+/u);
	const hasTrailingSpace = /\s$/u.test(argumentPrefix);
	const tokenIndex = hasTrailingSpace ? parts.length : Math.max(parts.length - 1, 0);
	const currentToken = hasTrailingSpace ? "" : parts.at(-1) ?? "";
	return {
		action: parts[0]?.toLowerCase() ?? "",
		currentToken: currentToken.toLowerCase(),
		previousTokens: hasTrailingSpace ? parts : parts.slice(0, -1),
		tokenIndex,
	};
};

/**
 * @param {string} argumentPrefix
 * @param {{ value: string; label: string; description?: string }[]} items
 */
const completeArgumentToken = (argumentPrefix, items) => {
	const { currentToken, previousTokens } = getCompletionState(argumentPrefix);
	const prefix = previousTokens.length > 0 ? `${previousTokens.join(" ")} ` : "";
	const matches = items.filter((item) => item.value.toLowerCase().startsWith(currentToken) || item.label.toLowerCase().includes(currentToken));
	return matches.length > 0
		? matches.map((item) => ({
				...item,
				value: `${prefix}${item.value} `,
			}))
		: null;
};

/** @param {string} argumentPrefix */
export const getContextPolicyArgumentCompletions = (argumentPrefix) => {
	const { action, tokenIndex } = getCompletionState(argumentPrefix);
	if (tokenIndex === 0) {
		return completeArgumentToken(argumentPrefix, ACTION_COMPLETIONS);
	}
	if (action === "source") {
		if (tokenIndex === 1) return completeArgumentToken(argumentPrefix, getSourceCompletions());
		if (tokenIndex === 2) return completeArgumentToken(argumentPrefix, TOGGLE_COMPLETIONS);
		if (tokenIndex === 3) return completeArgumentToken(argumentPrefix, TARGET_COMPLETIONS);
		return null;
	}
	if (action === "default") {
		if (tokenIndex === 1) return completeArgumentToken(argumentPrefix, TOGGLE_COMPLETIONS);
		if (tokenIndex === 2) return completeArgumentToken(argumentPrefix, TARGET_COMPLETIONS);
		return null;
	}
	if (action === "md" || action === "skill" || action === "skill-path" || action === "mcp-tool") {
		if (tokenIndex === 2) return completeArgumentToken(argumentPrefix, TOGGLE_COMPLETIONS);
		return null;
	}
	if (action === "mcp") {
		return tokenIndex === 1 ? completeArgumentToken(argumentPrefix, TOGGLE_COMPLETIONS) : null;
	}
	if (action === "mcp-server") {
		if (tokenIndex === 1) return completeArgumentToken(argumentPrefix, getMcpServerCompletions());
		if (tokenIndex === 2) return completeArgumentToken(argumentPrefix, TOGGLE_COMPLETIONS);
		return null;
	}
	if (action === "mcp-enable-server" || action === "mcp-disable-server") {
		return tokenIndex === 1 ? completeArgumentToken(argumentPrefix, getMcpServerCompletions()) : null;
	}
	return null;
};

/**
 * @param {string} args
 * @param {ExtensionContext & { hasUI: true }} ctx
 */
const handleContextPolicyCommand = async (args, ctx) => {
	const state = getProjectState(ctx.cwd);
	const projectConfigPath = getProjectConfigPath(state.projectRoot);
	let existing = readPolicyFile(projectConfigPath) ?? emptyPolicy();
	const parts = args.trim().split(/\s+/u).filter(Boolean);
	const action = (parts[0] ?? "overview").toLowerCase();
	if (action === "overview") {
		const { mode, policy } = getResolvedPolicy(ctx.cwd);
		ctx.ui.notify(`${formatStatus({ mode, policy, state })}\n\n${usage()}`, "info");
		return;
	}
	if (action === "status") {
		const { mode, policy } = getResolvedPolicy(ctx.cwd);
		ctx.ui.notify(formatStatus({ mode, policy, state }), "info");
		return;
	}
	if (["help", "options", "usage", "?"].includes(action)) {
		ctx.ui.notify(usage(), "info");
		return;
	}
	if (action === "on" || action === "off") {
		existing.enabled = action === "on";
		writeProjectPolicy(existing, projectConfigPath);
		if (action === "on") {
			writeContextMarkers(state);
		} else {
			clearContextMarkers(state);
		}
		ctx.ui.notify(`${action === "on" ? "Enabled" : "Disabled"} context-policy for ${state.projectRoot}`, "info");
		return;
	}
	if (action === "source") {
		const source = parts[1]?.toLowerCase();
		const toggle = parseCommandToggle(parts[2]);
		const target = (parts[3] ?? "both").toLowerCase();
		if ((!isSourceName(source) && source !== "all") || toggle === undefined || !["context", "skills", "both"].includes(target)) {
			ctx.ui.notify(usage("Invalid source command."), "warning");
			return;
		}
		const sources = source === "all" ? [...SOURCE_NAMES] : [source];
		existing.enabled = true;
		if (target === "context" || target === "both") {
			existing.contextFiles = existing.contextFiles ?? { default: true, sources: {}, paths: {} };
			existing.contextFiles.sources = existing.contextFiles.sources ?? {};
			for (const sourceName of sources) {
				existing.contextFiles.sources[sourceName] = toggle;
			}
		}
		if (target === "skills" || target === "both") {
			existing.skills = existing.skills ?? { default: true, sources: {}, names: {}, paths: {} };
			existing.skills.sources = existing.skills.sources ?? {};
			for (const sourceName of sources) {
				existing.skills.sources[sourceName] = toggle;
			}
		}
		writeProjectPolicy(existing, projectConfigPath);
		writeContextMarkers(state);
		ctx.ui.notify(`Set ${source} ${target} source ${toggle ? "on" : "off"} for ${state.projectRoot}`, "info");
		return;
	}
	if (action === "default") {
		const toggle = parseCommandToggle(parts[1]);
		const target = (parts[2] ?? "both").toLowerCase();
		if (toggle === undefined || !["context", "skills", "both"].includes(target)) {
			ctx.ui.notify(usage("Invalid default command."), "warning");
			return;
		}
		existing.enabled = true;
		if (target === "context" || target === "both") {
			existing.contextFiles = existing.contextFiles ?? { default: true, sources: {}, paths: {} };
			existing.contextFiles.default = toggle;
		}
		if (target === "skills" || target === "both") {
			existing.skills = existing.skills ?? { default: true, sources: {}, names: {}, paths: {} };
			existing.skills.default = toggle;
		}
		writeProjectPolicy(existing, projectConfigPath);
		writeContextMarkers(state);
		ctx.ui.notify(`Set ${target} default to ${toggle ? "keep" : "drop"} for ${state.projectRoot}`, "info");
		return;
	}
	if (action === "md") {
		const targetPath = parts[1];
		const toggle = parseCommandToggle(parts[2]);
		if (!targetPath || toggle === undefined) {
			ctx.ui.notify(usage("Invalid md command."), "warning");
			return;
		}
		existing.enabled = true;
		existing.contextFiles = existing.contextFiles ?? { default: true, sources: {}, paths: {} };
		existing.contextFiles.paths = existing.contextFiles.paths ?? {};
		existing.contextFiles.paths[normalizeCommandPath(targetPath)] = toggle;
		writeProjectPolicy(existing, projectConfigPath);
		writeContextMarkers(state);
		ctx.ui.notify(`Set context file ${normalizeCommandPath(targetPath)} ${toggle ? "on" : "off"}`, "info");
		return;
	}
	if (action === "skill") {
		const name = parts[1];
		const toggle = parseCommandToggle(parts[2]);
		if (!name || toggle === undefined) {
			ctx.ui.notify(usage("Invalid skill command."), "warning");
			return;
		}
		existing.enabled = true;
		existing.skills = existing.skills ?? { default: true, sources: {}, names: {}, paths: {} };
		existing.skills.names = existing.skills.names ?? {};
		existing.skills.names[name] = toggle;
		writeProjectPolicy(existing, projectConfigPath);
		writeContextMarkers(state);
		ctx.ui.notify(`Set skill ${name} ${toggle ? "on" : "off"}`, "info");
		return;
	}
	if (action === "skill-path") {
		const targetPath = parts[1];
		const toggle = parseCommandToggle(parts[2]);
		if (!targetPath || toggle === undefined) {
			ctx.ui.notify(usage("Invalid skill-path command."), "warning");
			return;
		}
		existing.enabled = true;
		existing.skills = existing.skills ?? { default: true, sources: {}, names: {}, paths: {} };
		existing.skills.paths = existing.skills.paths ?? {};
		existing.skills.paths[normalizeCommandPath(targetPath)] = toggle;
		writeProjectPolicy(existing, projectConfigPath);
		writeContextMarkers(state);
		ctx.ui.notify(`Set skill path ${normalizeCommandPath(targetPath)} ${toggle ? "on" : "off"}`, "info");
		return;
	}
	if (action === "mcp") {
		const toggle = parseCommandToggle(parts[1]);
		if (toggle === undefined) {
			ctx.ui.notify(usage("Invalid mcp command."), "warning");
			return;
		}
		existing.enabled = true;
		existing.mcp = existing.mcp ?? { default: true, servers: {}, tools: {} };
		existing.mcp.default = toggle;
		writeProjectPolicy(existing, projectConfigPath);
		writeContextMarkers(state);
		ctx.ui.notify(`Set MCP default to ${toggle ? "keep" : "drop"} for ${state.projectRoot}`, "info");
		return;
	}
	if (action === "mcp-server") {
		const server = parts[1];
		const toggle = parseCommandToggle(parts[2]);
		if (!server || toggle === undefined) {
			ctx.ui.notify(usage("Invalid mcp-server command."), "warning");
			return;
		}
		existing.enabled = true;
		existing.mcp = existing.mcp ?? { default: true, servers: {}, tools: {} };
		existing.mcp.servers = existing.mcp.servers ?? {};
		existing.mcp.servers[server] = toggle;
		writeProjectPolicy(existing, projectConfigPath);
		writeContextMarkers(state);
		ctx.ui.notify(`Set MCP server ${server} ${toggle ? "on" : "off"}`, "info");
		return;
	}
	if (action === "mcp-tool") {
		const tool = parts[1];
		const toggle = parseCommandToggle(parts[2]);
		if (!tool || toggle === undefined) {
			ctx.ui.notify(usage("Invalid mcp-tool command."), "warning");
			return;
		}
		existing.enabled = true;
		existing.mcp = existing.mcp ?? { default: true, servers: {}, tools: {} };
		existing.mcp.tools = existing.mcp.tools ?? {};
		existing.mcp.tools[tool] = toggle;
		writeProjectPolicy(existing, projectConfigPath);
		writeContextMarkers(state);
		ctx.ui.notify(`Set MCP tool ${tool} ${toggle ? "on" : "off"}`, "info");
		return;
	}
	if (action === "mcp-disable-all") {
		const mcpConfig = readMcpConfig();
		const servers = getKnownMcpServers();
		mcpConfig.disabledServers = [...new Set([...mcpConfig.disabledServers, ...servers])];
		writeMcpConfig(mcpConfig);
		existing.enabled = true;
		existing.mcp = existing.mcp ?? { default: true, servers: {}, tools: {} };
		existing.mcp.default = false;
		writeProjectPolicy(existing, projectConfigPath);
		writeContextMarkers(state);
		ctx.ui.notify(`Disabled ${servers.length} known MCP servers at startup and set MCP tools to drop. Run /reload to apply startup changes.`, "info");
		return;
	}
	if (action === "mcp-enable-server" || action === "mcp-disable-server") {
		const server = parts[1];
		if (!server) {
			ctx.ui.notify(usage(`Invalid ${action} command.`), "warning");
			return;
		}
		const enable = action === "mcp-enable-server";
		const targets = expandMcpServerTargets(server);
		const targetSet = new Set(targets);
		const mcpConfig = readMcpConfig();
		mcpConfig.disabledServers = enable
			? mcpConfig.disabledServers.filter((entry) => !targetSet.has(entry))
			: [...new Set([...mcpConfig.disabledServers, ...targets])];
		writeMcpConfig(mcpConfig);
		existing.enabled = true;
		existing.mcp = existing.mcp ?? { default: true, servers: {}, tools: {} };
		existing.mcp.servers = existing.mcp.servers ?? {};
		for (const target of targets) {
			existing.mcp.servers[target] = enable;
		}
		writeProjectPolicy(existing, projectConfigPath);
		writeContextMarkers(state);
		ctx.ui.notify(`${enable ? "Enabled" : "Disabled"} ${targets.length} MCP server${targets.length === 1 ? "" : "s"} (${targets.join(", ")}) at startup and set prompt policy ${enable ? "on" : "off"}. Run /reload to apply startup changes.`, "info");
		return;
	}
	if (action === "settings") {
		ctx.ui.notify("Pi does not currently expose a plugin-specific /settings panel API here. context-policy reads .pi/settings.json `contextPolicy` and .pi/context-policy.json; use /context-policy commands to edit the project policy now.", "info");
		return;
	}
	ctx.ui.notify(usage("Unknown context-policy command."), "warning");
};

/**
 * @param {string} args
 * @param {ExtensionContext & { hasUI: true }} ctx
 */
const handleLegacyCommand = async (args, ctx) => {
	const state = getProjectState(ctx.cwd);
	const action = (args.trim() || "status").toLowerCase();
	if (action === "status") {
		const { mode } = getResolvedPolicy(ctx.cwd);
		ctx.ui.notify(`${LEGACY_COMMAND}: ${mode.enabled ? `enabled via ${mode.source}` : "disabled"} (${state.projectRoot})`, "info");
		return;
	}
	if (action === "on") {
		for (const root of getMarkerRoots(state)) {
			mkdirSync(dirname(getLegacyMarkerPath(root)), { recursive: true });
			writeFileSync(getLegacyMarkerPath(root), "\n");
		}
		ctx.ui.notify(`Enabled legacy local-agents-only policy for ${state.projectRoot}`, "info");
		return;
	}
	if (action === "off") {
		for (const root of getMarkerRoots(state)) {
			rmSync(getLegacyMarkerPath(root), { force: true });
		}
		ctx.ui.notify(`Disabled legacy local-agents-only policy for ${state.projectRoot}`, "info");
		return;
	}
	ctx.ui.notify("Usage: /local-agents-only [status|on|off]. Use /context-policy for per-source and per-skill controls.", "warning");
};

/** @param {ExtensionContext} ctx */
const setStatus = (ctx) => {
	if (!ctx.hasUI) {
		return;
	}
	ctx.ui.setStatus(COMMAND, undefined);
};

/** @param {ExtensionAPI} pi */
export default function contextPolicy(pi) {
	pi.registerCommand(COMMAND, {
		description: "Configure context file and skill loading policy",
		getArgumentCompletions: getContextPolicyArgumentCompletions,
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				return;
			}
			try {
				await handleContextPolicyCommand(args, /** @type {ExtensionContext & { hasUI: true }} */ (ctx));
				setStatus(ctx);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`context-policy unchanged: ${reason}`, "error");
			}
		},
	});
	pi.registerCommand(LEGACY_COMMAND, {
		description: "Compatibility alias for legacy local AGENTS prompt context",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				return;
			}
			try {
				await handleLegacyCommand(args, /** @type {ExtensionContext & { hasUI: true }} */ (ctx));
				setStatus(ctx);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`local-agents-only unchanged: ${reason}`, "error");
			}
		},
	});
	pi.on("session_start", (_event, ctx) => {
		setStatus(ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.hasUI) {
			ctx.ui.setStatus(COMMAND, undefined);
		}
	});
	pi.on("before_agent_start", (event, ctx) => {
		const { policy, mode } = getResolvedPolicy(ctx.cwd);
		if (!mode.enabled) {
			return undefined;
		}
		const result = applyContextPolicy(event.systemPrompt, policy, event.systemPromptOptions);
		return result.prompt === event.systemPrompt ? undefined : { systemPrompt: result.prompt };
	});
	pi.on("before_provider_request", (event, ctx) => {
		const { policy, mode } = getResolvedPolicy(ctx.cwd);
		if (!mode.enabled) {
			return undefined;
		}
		const payload = filterMcpToolsFromProviderPayload(event.payload, policy);
		return payload === event.payload ? undefined : payload;
	});
}
