import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import plugin from "../index.mjs";
import { createPlugin, readSkill } from "../lib/plugin.mjs";
import { configPath, contractHome, defaultConfigDir, expandHome, normalizeOrigin } from "../lib/upstream.mjs";

const execFileAsync = promisify(execFile);
const testUpstream = "example.com/org/repo";
const testOrigin = "git@example.com:org/repo.git";
const available = async () => true;

type Command = { name: string; execute: (input: { sessionID: string }) => Promise<void> };

function fakeContext(directory: string) {
	const transforms: Record<string, ((editor: never) => void)[]> = { mcp: [], skill: [], command: [] };
	const synthetic: { sessionID: string; text: string; description: string }[] = [];
	let reloads = 0;
	const domain = (name: string) => ({
		transform: async (callback: (editor: never) => void) => {
			transforms[name].push(callback);
			return { dispose: async () => {} };
		},
		reload: async () => {
			if (name === "mcp") reloads++;
		},
	});
	const ctx = {
		location: { directory },
		mcp: domain("mcp"),
		skill: domain("skill"),
		command: domain("command"),
		session: {
			synthetic: async (input: { sessionID: string; text: string; description: string }) => {
				synthetic.push({ sessionID: input.sessionID, text: input.text, description: input.description });
			},
		},
	};

	return {
		ctx: ctx as never,
		synthetic,
		reloads: () => reloads,
		mcpServers() {
			const servers = new Map<string, unknown>();
			const editor = { set: (name: string, config: unknown) => servers.set(name, config) };
			for (const callback of transforms.mcp) callback(editor as never);
			return Object.fromEntries(servers);
		},
		skills() {
			const skills: { id: string; name: string; path: string; content: string }[] = [];
			const editor = { get: () => undefined, add: (skill: (typeof skills)[number]) => skills.push(skill) };
			for (const callback of transforms.skill) callback(editor as never);
			return skills;
		},
		commands() {
			const commands = new Map<string, Command>();
			const editor = { add: (command: Command) => commands.set(command.name, command) };
			for (const callback of transforms.command) callback(editor as never);
			return commands;
		},
	};
}

async function tempDir(t: TestContext): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "mcpls-plugin-test-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

async function configDirWith(t: TestContext, contents: string): Promise<string> {
	const directory = await tempDir(t);
	await writeFile(join(directory, "mcpls-trusted-workspaces.json"), contents);
	return directory;
}

async function createCheckout(t: TestContext, origin: string | null = testOrigin): Promise<string> {
	const checkout = join(await tempDir(t), "checkout");
	await mkdir(checkout);
	await execFileAsync("git", ["-C", checkout, "init", "--quiet"]);
	if (origin) await execFileAsync("git", ["-C", checkout, "config", "remote.origin.url", origin]);
	return checkout;
}

async function createRepoConfig(t: TestContext): Promise<string> {
	const path = join(await tempDir(t), "mcpls.toml");
	await writeFile(path, "[workspace]\nroots = []\n");
	return path;
}

async function configureRepo(t: TestContext, repoConfig?: string): Promise<{ configDir: string; repoConfig: string }> {
	const path = repoConfig ?? (await createRepoConfig(t));
	return { configDir: await configDirWith(t, JSON.stringify({ repoConfigs: { [testUpstream]: path } })), repoConfig: path };
}

async function start(directory: string, overrides: Parameters<typeof createPlugin>[0], t: TestContext) {
	const warn = t.mock.method(console, "warn", () => {});
	const fake = fakeContext(directory);
	await createPlugin(overrides).setup(fake.ctx);
	return { ...fake, warnings: () => warn.mock.calls.map((call) => String(call.arguments[0])) };
}

test("default export is an OpenCode plugin", () => {
	assert.equal(plugin.id, "mcpls-trusted-workspaces");
	assert.equal(typeof plugin.setup, "function");
});

test("registers mcpls for a nested directory in a configured checkout", async (t) => {
	const { configDir, repoConfig } = await configureRepo(t);
	const checkout = await createCheckout(t);
	const nested = join(checkout, "nested", "directory");
	await mkdir(nested, { recursive: true });

	const session = await start(nested, { configDir, mcplsAvailable: available }, t);

	assert.deepEqual(session.warnings(), []);
	assert.deepEqual(session.mcpServers(), {
		mcpls: {
			type: "local",
			command: ["mcpls", "--config", repoConfig, "--workspace-trust", "trusted"],
			cwd: await realpath(checkout),
			timeout: { startup: 120_000, execution: 120_000 },
		},
	});
});

test("shares an upstream config across checkout paths and origin URL styles", async (t) => {
	const shared = await createRepoConfig(t);
	const configDir = await configDirWith(t, JSON.stringify({ repoConfigs: { "example.com/example-org/shared-repo": shared } }));

	for (const origin of ["git@example.com:example-org/shared-repo.git", "https://example.com/example-org/shared-repo.git"]) {
		const checkout = await createCheckout(t, origin);
		const session = await start(checkout, { configDir, mcplsAvailable: available }, t);
		const server = session.mcpServers().mcpls as { command: string[]; cwd: string };
		assert.equal(server.command[2], shared);
		assert.equal(server.cwd, await realpath(checkout));
	}
});

for (const [name, setup] of [
	["an unmapped upstream", async (t: TestContext) => ({ configDir: await configDirWith(t, '{"repoConfigs":{}}'), directory: await createCheckout(t) })],
	["a checkout without an upstream", async (t: TestContext) => ({ configDir: (await configureRepo(t)).configDir, directory: await createCheckout(t, null) })],
	["a directory outside Git", async (t: TestContext) => ({ configDir: (await configureRepo(t)).configDir, directory: await tempDir(t) })],
	["no user configuration", async (t: TestContext) => ({ configDir: await tempDir(t), directory: await createCheckout(t) })],
] as const) {
	test(`warns and skips registration for ${name}`, async (t) => {
		const { configDir, directory } = await setup(t);
		const session = await start(directory, { configDir, mcplsAvailable: available }, t);
		assert.deepEqual(session.mcpServers(), {});
		assert.equal(session.warnings().length, 1);
		assert.match(session.warnings()[0], /is not trusted, so mcpls LSP is off/);
	});
}

test("warns and skips registration when the mapped TOML is missing", async (t) => {
	const missing = join(await tempDir(t), "missing.toml");
	const { configDir } = await configureRepo(t, missing);
	const session = await start(await createCheckout(t), { configDir, mcplsAvailable: available }, t);
	assert.deepEqual(session.mcpServers(), {});
	assert.match(session.warnings()[0], new RegExp(`the mapped config file does not exist: ${missing}`));
});

test("warns and skips registration when mcpls is not on PATH", async (t) => {
	const { configDir } = await configureRepo(t);
	const checkout = await createCheckout(t);
	const bin = await tempDir(t);
	const { stdout } = await execFileAsync("which", ["git"]);
	await symlink(stdout.trim(), join(bin, "git"));
	const previous = process.env.PATH;
	process.env.PATH = bin;
	t.after(() => {
		process.env.PATH = previous;
	});

	const session = await start(checkout, { configDir }, t);

	assert.deepEqual(session.mcpServers(), {});
	assert.match(session.warnings()[0], /mcpls is unavailable/);
});

for (const [name, contents, pattern] of [
	["an unusable repoConfigs shape", JSON.stringify({ repoConfigs: [] }), /repoConfigs must map repository names/],
	["a config file that is not JSON", "{ repoConfigs: ", /not valid JSON/],
	["a relative config path", JSON.stringify({ repoConfigs: { [testUpstream]: "mcpls.toml" } }), /must be an absolute path/],
] as const) {
	test(`warns and skips registration for ${name}`, async (t) => {
		const configDir = await configDirWith(t, contents);
		const session = await start(await createCheckout(t), { configDir, mcplsAvailable: available }, t);
		assert.deepEqual(session.mcpServers(), {});
		assert.match(session.warnings()[0], pattern);
		assert.match(session.warnings()[0], /mcpls-trusted-workspaces\.json/);
		assert.match(session.warnings()[0], /\/mcpls-reload/);
	});
}

test("accepts a config file with a byte-order mark", async (t) => {
	const repoConfig = await createRepoConfig(t);
	const configDir = await configDirWith(t, `\uFEFF${JSON.stringify({ repoConfigs: { [testUpstream]: repoConfig } })}`);
	const session = await start(await createCheckout(t), { configDir, mcplsAvailable: available }, t);
	assert.ok(session.mcpServers().mcpls);
});

test("/mcpls-reload picks up a mapping added after startup", async (t) => {
	const configDir = await configDirWith(t, '{"repoConfigs":{}}');
	const checkout = await createCheckout(t);
	const session = await start(checkout, { configDir, mcplsAvailable: available }, t);
	assert.deepEqual(session.mcpServers(), {});

	const repoConfig = await createRepoConfig(t);
	await writeFile(join(configDir, "mcpls-trusted-workspaces.json"), JSON.stringify({ repoConfigs: { [testUpstream]: repoConfig } }));
	await session.commands().get("mcpls-reload")!.execute({ sessionID: "s1" });

	assert.equal(session.reloads(), 1);
	assert.equal((session.mcpServers().mcpls as { command: string[] }).command[2], repoConfig);
	assert.equal(session.synthetic.length, 1);
	assert.match(session.synthetic[0].text, /registered as the "mcpls" MCP server/);
	assert.equal(session.synthetic[0].description, `mcpls on: ${testUpstream} → ${repoConfig}`);
});

test("/mcpls-status explains why mcpls is off", async (t) => {
	const configDir = await configDirWith(t, '{"repoConfigs":{}}');
	const session = await start(await createCheckout(t), { configDir, mcplsAvailable: available }, t);
	await session.commands().get("mcpls-status")!.execute({ sessionID: "s1" });
	assert.deepEqual(session.synthetic.map((entry) => entry.sessionID), ["s1"]);
	assert.match(session.synthetic[0].text, /^mcpls: off\nexample\.com\/org\/repo is not trusted/);
	assert.equal(session.synthetic[0].description, `mcpls off: ${testUpstream} is not trusted, so mcpls LSP is off.`);
});

test("ships the mcpls-config skill", async (t) => {
	const configDir = await configDirWith(t, '{"repoConfigs":{}}');
	const session = await start(await createCheckout(t), { configDir, mcplsAvailable: available }, t);
	const [skill] = session.skills();
	assert.equal(skill.id, "mcpls-config");
	assert.equal(skill.name, "mcpls-config");
	assert.ok(skill.path.endsWith("skills/mcpls-config/SKILL.md"));
	assert.doesNotMatch(skill.content, /^---/);
	assert.match(readSkill(skill.path).description ?? "", /^Trust a Git upstream/);
});

test("normalizes origin URLs to host and path", () => {
	assert.equal(normalizeOrigin("git@github.com:Org/repo.git"), "github.com/Org/repo");
	assert.equal(normalizeOrigin("https://github.com/Org/repo.git"), "github.com/Org/repo");
	assert.equal(normalizeOrigin("ssh://git@github.com/Org/repo.git"), "github.com/Org/repo");
	assert.equal(normalizeOrigin("https://Example.COM:8443/Org/repo/"), "example.com/Org/repo");
	assert.equal(normalizeOrigin("  git@example.com:Org/repo  "), "example.com/Org/repo");
	assert.equal(normalizeOrigin("/home/doug/code/learn-python"), null);
	assert.equal(normalizeOrigin(""), null);
});

test("probe script fails fast when mcpls never answers", async (t) => {
	const bin = await tempDir(t);
	await writeFile(join(bin, "mcpls"), "#!/bin/sh\nsleep 60\n", { mode: 0o755 });
	const work = await tempDir(t);
	const file = join(work, "probe.py");
	await writeFile(file, "def f(): pass\n");
	const config = join(work, "probe.toml");
	await writeFile(config, "[workspace]\nroots = []\n");
	const script = fileURLToPath(new URL("../scripts/probe.mjs", import.meta.url));

	const started = Date.now();
	const error = await execFileAsync(process.execPath, [script, file, "--config", config, "--timeout", "1"], {
		timeout: 20_000,
		env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
	}).then(
		() => undefined,
		(failure: { code?: number }) => failure,
	);

	assert.equal(error?.code, 2);
	assert.ok(Date.now() - started < 15_000, "the request timeout should end the run");
});

test("scripts answer --help without an error exit", async () => {
	const probe = fileURLToPath(new URL("../scripts/probe.mjs", import.meta.url));
	const trust = fileURLToPath(new URL("../scripts/trust.mjs", import.meta.url));
	assert.match((await execFileAsync(process.execPath, [probe, "--help"])).stdout, /usage: opencode-mcpls-probe/);
	assert.match((await execFileAsync(process.execPath, [trust, "--help"])).stdout, /usage: opencode-mcpls-trust/);
});

test("trust script writes a mapping into OpenCode's config directory", async (t) => {
	const xdg = await tempDir(t);
	const checkout = await createCheckout(t);
	const repoConfig = await createRepoConfig(t);
	const trust = fileURLToPath(new URL("../scripts/trust.mjs", import.meta.url));

	const { stdout } = await execFileAsync(process.execPath, [trust, checkout, "--config", repoConfig], {
		env: { ...process.env, XDG_CONFIG_HOME: xdg },
	});

	assert.match(stdout, /\/mcpls-reload/);
	const session = await start(checkout, { configDir: join(xdg, "opencode"), mcplsAvailable: available }, t);
	assert.ok(session.mcpServers().mcpls);
});

test("expands and contracts home-relative paths", () => {
	const home = homedir();
	assert.equal(expandHome("~/x/y.toml"), join(home, "x/y.toml"));
	assert.equal(expandHome("~"), home);
	assert.equal(expandHome("/abs/y.toml"), "/abs/y.toml");
	assert.equal(contractHome(join(home, "x/y.toml")), "~/x/y.toml");
	assert.equal(contractHome("/abs/y.toml"), "/abs/y.toml");
});

test("uses OpenCode's global config directory", () => {
	const fallback = join(homedir(), ".config", "opencode");
	assert.equal(defaultConfigDir({}), fallback);
	assert.equal(defaultConfigDir({ XDG_CONFIG_HOME: "" }), fallback);
	assert.equal(defaultConfigDir({ XDG_CONFIG_HOME: "/tmp/xdg" }), "/tmp/xdg/opencode");
	assert.equal(defaultConfigDir({ XDG_CONFIG_HOME: "~/xdg" }), join(homedir(), "xdg", "opencode"));
	assert.equal(configPath("/tmp/oc"), "/tmp/oc/mcpls-trusted-workspaces.json");
	assert.equal(configPath(), join(fallback, "mcpls-trusted-workspaces.json"));
});
