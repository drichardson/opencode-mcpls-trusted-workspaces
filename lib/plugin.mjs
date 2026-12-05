import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { contractHome } from "./upstream.mjs";
import { resolveWorkspace, serverConfig } from "./workspace.mjs";

export const PLUGIN_ID = "mcpls-trusted-workspaces";
export const SERVER_NAME = "mcpls";

/**
 * @param {string} path
 * @returns {{ name: string, description?: string, content: string }}
 */
export function readSkill(path) {
	const text = readFileSync(path, "utf8");
	const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
	const frontmatter = match?.[1] ?? "";
	/** @param {string} field */
	const field = (field) => frontmatter.match(new RegExp(`^${field}:[ \\t]*(.*)$`, "m"))?.[1]?.trim() || undefined;
	const description = field("description");
	return {
		name: field("name") ?? "mcpls-config",
		...(description ? { description } : {}),
		content: match ? text.slice(match[0].length) : text,
	};
}

/**
 * The TUI renders a synthetic entry as its one-line description only; the full text goes to the model.
 * @param {import("./workspace.mjs").Workspace} workspace
 */
export function statusLine(workspace) {
	if (!workspace.trusted) return `mcpls off: ${workspace.reason.split("\n")[0]}`;
	return `mcpls on: ${workspace.upstream} → ${contractHome(workspace.config)}`;
}

/** @param {import("./workspace.mjs").Workspace} workspace */
function statusText(workspace) {
	if (!workspace.trusted) return `mcpls: off\n${workspace.reason}`;
	return [
		`mcpls: registered as the "${SERVER_NAME}" MCP server`,
		`checkout: ${workspace.checkout}`,
		`upstream: ${workspace.upstream}`,
		`config: ${workspace.config}`,
	].join("\n");
}

/**
 * @param {{ configDir?: string, mcplsAvailable?: () => Promise<boolean> }} [overrides]
 * @returns {import("@opencode/plugin").Plugin.Plugin}
 */
export function createPlugin(overrides = {}) {
	return {
		id: PLUGIN_ID,
		async setup(ctx) {
			const directory = ctx.location.directory;
			const resolveHere = () => resolveWorkspace(directory, overrides);
			let workspace = await resolveHere();
			if (!workspace.trusted) console.warn(`[${PLUGIN_ID}] ${workspace.reason}`);

			await ctx.mcp.transform((editor) => {
				if (workspace.trusted) editor.set(SERVER_NAME, serverConfig(workspace));
			});

			const skillPath = fileURLToPath(new URL("../skills/mcpls-config/SKILL.md", import.meta.url));
			const skill = readSkill(skillPath);
			await ctx.skill.transform((editor) => {
				if (editor.get(skill.name)) return;
				editor.add(
					/** @type {import("@opencode/plugin").Skill.Info} */ (
						/** @type {unknown} */ ({ id: skill.name, ...skill, path: skillPath })
					),
				);
			});

			/** @param {string} sessionID */
			const report = (sessionID) =>
				ctx.session
					.synthetic(
						/** @type {never} */ ({
							sessionID,
							text: statusText(workspace),
							description: statusLine(workspace),
							metadata: { source: PLUGIN_ID },
							resume: false,
						}),
					)
					.catch((/** @type {unknown} */ error) =>
						console.warn(`[${PLUGIN_ID}] status report failed: ${error instanceof Error ? error.message : error}`),
					);

			await ctx.command.transform((editor) => {
				editor.add({
					name: "mcpls-status",
					description: "Show whether mcpls LSP is on for this checkout, and why",
					execute: async ({ sessionID }) => {
						await report(sessionID);
					},
				});
				editor.add({
					name: "mcpls-reload",
					description: "Re-read the mcpls trust mapping and restart the mcpls MCP server",
					execute: async ({ sessionID }) => {
						workspace = await resolveHere();
						await ctx.mcp.reload();
						await report(sessionID);
					},
				});
			});
		},
	};
}
