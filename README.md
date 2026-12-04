# opencode-mcpls-trusted-workspaces

An [OpenCode](https://opencode.ai) V2 plugin that starts [mcpls](https://github.com/bug-ops/mcpls) on demand for explicitly configured Git upstreams. Each directory gets a checkout-local MCP server and workspace while sharing one user-managed TOML per upstream.

It is the OpenCode counterpart of [pi-mcpls-trusted-workspaces](https://github.com/drichardson/pi-mcpls-trusted-workspaces).

## Install

```bash
opencode plugin add opencode-mcpls-trusted-workspaces
```

Or list it in `~/.config/opencode/opencode.json`:

```jsonc
"plugins": ["opencode-mcpls-trusted-workspaces"]
```

Git sources (`github:drichardson/opencode-mcpls-trusted-workspaces#main`) and absolute paths to a local checkout work too. The package is plain JavaScript, so there is no build step.

## Included resources

- An MCP transform that registers a `mcpls` local server for trusted checkouts
- The `mcpls-config` skill for configuring and validating new repositories
- `/mcpls-status` and `/mcpls-reload` commands

## Requirements

- OpenCode V2
- `mcpls` and `git` on the OpenCode server's `PATH`
- Language servers and toolchains required by each repository

## Configure

Create `~/.config/opencode/mcpls-trusted-workspaces.json` (`$XDG_CONFIG_HOME/opencode/` when set):

```json
{
  "repoConfigs": {
    "github.com/example/project": "~/.config/opencode/mcpls/project.toml"
  }
}
```

Mapping values must be absolute paths (`~/...` is fine); a relative path, invalid JSON, or an unusable `repoConfigs` shape is reported rather than silently skipped.

Each exact normalized upstream mapping is both a trust decision and a config selection. SSH and HTTPS origins normalize to `host/org/repo` without `.git`.

### What the mapping trusts

The key is the checkout's own `remote.origin.url`, which lives in `.git/config`. A clone records the URL it came from, but a copied or hand-built working tree can claim any upstream — so a directory that ships a `.git` naming a repository you trust is treated as that repository. Treat a working tree you did not clone yourself with the same suspicion as the code inside it.

Two smaller consequences of the same design:

- Ports are dropped when normalizing, so `host:8443/org/repo` and `host/org/repo` share one entry.
- `git` and `mcpls` come from the OpenCode server's inherited `PATH`.

No mcpls configuration is read from a checkout: a mapped path must be absolute, and only your config selects it.

The packaged helper writes it for you:

```bash
npx -p opencode-mcpls-trusted-workspaces opencode-mcpls-trust ~/code/project --config ~/.config/opencode/mcpls/project.toml
```

It normalizes the origin the same way the plugin does, preserves other entries, and refuses a config path that does not exist. From a checkout, `node scripts/trust.mjs` takes the same arguments.

Create the referenced TOML:

```toml
[workspace]
roots = []

[[lsp_servers]]
name = "example-language-server"
language_id = "language"
command = "example-language-server"
args = ["--stdio"]
file_patterns = ["**/*.ext"]
timeout_seconds = 120
request_timeout_seconds = 120
```

Use `roots = []` so the current checkout is the workspace. Relative `roots = ["."]` would resolve to the shared TOML's directory.

To check a config before relying on it, `npx -p opencode-mcpls-trusted-workspaces opencode-mcpls-probe <file> --config <toml>` drives mcpls for one file, waits out language-server startup, and prints the diagnostics along with any tool no server can answer. From a checkout, use `node scripts/probe.mjs`.

The `mcpls-config` skill provides detailed trust, setup, and validation guidance. Language servers that normally run inside a container or Nix environment can be launched through that wrapper so they see the same toolchain.

## Use

Open OpenCode in a configured checkout. The `mcpls` MCP server appears in `/mcps` and its tools become available. Untrusted directories, a missing TOML, or a missing `mcpls` leave the server unregistered and log a warning; `/mcpls-status` reports which one applies.

After changing the JSON mapping or a TOML, run `/mcpls-reload`. It re-reads the mapping for the current directory and restarts the server without restarting OpenCode. A changed `PATH` needs the OpenCode service restarted.

The plugin starts language-server commands taken from the user-approved TOML, so review both files before mapping a repository.

## Development

```bash
npm install
npm test
npm run typecheck
```

Tests run on plain Node with no dependencies, using the interpreter's TypeScript type stripping. Keep machine-specific trust mappings, wrapper paths, credentials, and repository TOMLs out of this repository.

`scripts/dev` runs a private `opencode serve` with every XDG directory under `.dev/`, this working tree as the only plugin, and a scratch checkout trusted through a throwaway mapping:

```bash
scripts/dev start
scripts/dev mcp                     # MCP servers and their state
scripts/dev skills
scripts/dev command mcpls-status
OPENCODE_MCPLS_DEV_TRUST=0 scripts/dev restart   # the untrusted path
scripts/dev reset
```

## Releasing

npm only shows the trusted publisher settings for a package that already exists, so the first version goes out by hand from a clean checkout:

```bash
npm publish --access public
```

Then open the package settings on npmjs.com and add a GitHub Actions trusted publisher for this repository and `publish.yml`, allowing `npm publish`. A new trusted publisher configuration expires if it does not complete a publish within two days, so add it when the next release is ready. Restricting token-based publishing afterwards leaves the workflow's OIDC identity as the only way in.

After that, publishing runs from a GitHub release. Bump `version` in `package.json`, commit, then publish a release whose tag is `v<version>`:

```bash
gh release create v0.1.1 --generate-notes
```

The `publish` workflow tests the tagged commit, checks the tag against `package.json`, and publishes straight to npm through [trusted publishing](https://docs.npmjs.com/trusted-publishers). Prerelease versions go to the `next` dist-tag instead of `latest`.
