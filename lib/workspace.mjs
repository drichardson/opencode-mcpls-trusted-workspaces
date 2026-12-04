import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import { configPath, expandHome, findGitRoot, findUpstream } from "./upstream.mjs";

const execFileAsync = promisify(execFile);

/** Bad user input: reported as a warning, never allowed to half-apply. */
export class ConfigError extends Error {
	/** @param {string} message */
	constructor(message) {
		super(message);
		this.name = "ConfigError";
	}
}

/**
 * Reads `{ "repoConfigs": { "host/org/repo": "/abs/path.toml" } }`. A missing file is an empty mapping.
 * @param {string} path
 * @returns {Promise<{ repoConfigs: Record<string, string> }>}
 */
export async function loadConfig(path) {
	let raw;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
			return { repoConfigs: {} };
		}
		throw new ConfigError(`${path}: ${error instanceof Error ? error.message : String(error)}`);
	}

	let config;
	try {
		config = JSON.parse(raw.replace(/^\uFEFF/, ""));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new ConfigError(`${path}: not valid JSON (${reason})`);
	}
	if (typeof config !== "object" || config === null || Array.isArray(config)) {
		throw new ConfigError(`${path}: expected a JSON object`);
	}

	const repoConfigs = config.repoConfigs ?? {};
	if (
		typeof repoConfigs !== "object" ||
		repoConfigs === null ||
		Array.isArray(repoConfigs) ||
		Object.entries(repoConfigs).some(
			([repo, configFile]) => repo.trim() === "" || typeof configFile !== "string" || configFile.trim() === "",
		)
	) {
		throw new ConfigError(`${path}: repoConfigs must map repository names to non-empty config paths`);
	}
	for (const [upstream, configFile] of Object.entries(repoConfigs)) {
		if (!isAbsolute(expandHome(configFile))) {
			throw new ConfigError(`${path}: repoConfigs["${upstream}"] must be an absolute path, not "${configFile}"`);
		}
	}
	return { repoConfigs };
}

export async function mcplsAvailable() {
	try {
		await execFileAsync("mcpls", ["--version"], { timeout: 5_000 });
		return true;
	} catch {
		return false;
	}
}

/**
 * @typedef {{ trusted: true, checkout: string, upstream: string, config: string }} Trusted
 * @typedef {{ trusted: false, upstream?: string | null, reason: string }} Untrusted
 * @typedef {Trusted | Untrusted} Workspace
 */

/**
 * Decides whether mcpls may run for a directory, and with which TOML.
 * An upstream mapping is both the trust decision and the config selection.
 * @param {string} directory
 * @param {{ configDir?: string, mcplsAvailable?: () => Promise<boolean> }} [options]
 * @returns {Promise<Workspace>}
 */
export async function resolveWorkspace(directory, options = {}) {
	const path = configPath(options.configDir);
	let settings;
	try {
		settings = await loadConfig(path);
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		return { trusted: false, reason: `${error.message}\nFix that entry, then run /mcpls-reload.` };
	}

	const gitRoot = await findGitRoot(directory);
	const checkout = gitRoot ? await realpath(gitRoot) : null;
	const upstream = checkout ? await findUpstream(checkout) : null;
	const repoConfig = upstream ? settings.repoConfigs[upstream] : undefined;
	if (!checkout || !upstream || !repoConfig) {
		return {
			trusted: false,
			upstream,
			reason: `${upstream ?? directory} is not trusted, so mcpls LSP is off.\nUse the mcpls-config skill to set it up, then run /mcpls-reload.`,
		};
	}

	const config = resolve(expandHome(repoConfig));
	if (!existsSync(config)) {
		return {
			trusted: false,
			upstream,
			reason: `the mapped config file does not exist: ${config}\nFix the repoConfigs entry in ${path}, then run /mcpls-reload.`,
		};
	}

	if (!(await (options.mcplsAvailable ?? mcplsAvailable)())) {
		return {
			trusted: false,
			upstream,
			reason:
				"mcpls is unavailable, so LSP tools are off for this trusted checkout.\nInstall it from https://github.com/bug-ops/mcpls and ensure it is on OpenCode's PATH, then run /mcpls-reload (restart the OpenCode service if you changed PATH).",
		};
	}

	return { trusted: true, checkout, upstream, config };
}

/**
 * @param {Trusted} workspace
 * @returns {import("@opencode/plugin").Mcp.ServerConfig}
 */
export function serverConfig(workspace) {
	return {
		type: "local",
		command: ["mcpls", "--config", workspace.config, "--workspace-trust", "trusted"],
		cwd: workspace.checkout,
		// Language servers can take minutes to index a large checkout on first start.
		timeout: { startup: 120_000, execution: 120_000 },
	};
}
