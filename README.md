# pi-context-policy

OMP/Pi extension for project-local control over prompt context files, skills, and MCP tools.

The extension is inert by default. It registers `/context-policy` and `/local-agents-only`; prompt rewriting starts only when policy is enabled by project config, marker files, or environment variables. It does not publish a footer/status-line entry.

## Install in OMP

OMP uses the Pi package system, so install this repository as a Git package:

```bash
pi install git:github.com/sunnymind369/pi-context-policy
```

If your OMP build exposes a plugin wrapper, the equivalent GitHub source is:

```bash
github:sunnymind369/pi-context-policy
```

Restart existing OMP sessions after installing so extension registration reloads.

## Enable or disable

```text
/context-policy on
/context-policy off
/context-policy status
/context-policy options
```

Project state is written under `.pi/` in the resolved project root:

- `.pi/context-policy.json` is the editable policy file.
- `.pi/context-policy` is the compatibility marker that turns policy on.
- `.pi/settings.json` may contain a `contextPolicy` object that overrides global policy.

Global policy may live at `$PI_CODING_AGENT_DIR/context-policy.json`. In OMP this usually resolves to `~/.omp/agent/context-policy.json`.

Environment overrides win last:

- `PI_CONTEXT_POLICY=1|true|yes|on` enables policy.
- `PI_CONTEXT_POLICY=0|false|no|off` disables policy.
- `PI_LOCAL_AGENTS_ONLY` keeps compatibility with the old local-only behavior.

## Source controls

Sources classify where context and skills came from:

- `pi`: `.pi`, `.omp`, or the Pi/OMP agent directory.
- `claude`: paths under `.claude`.
- `codex`: paths under `.codex`.
- `agents`: paths under `.agents` or named `AGENTS.md`.
- `project`: paths inside the current project root.
- `package`: package-provided resources or `node_modules`.
- `other`: user-scoped resources that do not match the above.

Examples:

```text
/context-policy source claude off both
/context-policy source codex off skills
/context-policy source pi on context
/context-policy default off skills
```

A denied source wins over an allowed source unless an exact path or skill-name override is set.

## Exact overrides

```text
/context-policy md /abs/path/AGENTS.md off
/context-policy skill vercel:nextjs on
/context-policy skill-path /abs/path/SKILL.md off
```

Exact skill-name overrides win first, then exact skill-path overrides, then source/default decisions. Exact context-file path overrides win before source/default decisions.

## MCP controls

Prompt policy can hide MCP tools from the generated tool list and from provider request payloads. Startup controls also update `$PI_CODING_AGENT_DIR/mcp.json` disabled servers; run `/reload` after changing startup controls.

```text
/context-policy mcp off
/context-policy mcp-enable-server cloudflare
/context-policy mcp-disable-server brightdata
/context-policy mcp-server cloudflare on
/context-policy mcp-tool mcp__brightdata_search_engine off
```

## Legacy alias

`/local-agents-only on|off|status` is retained for the old local AGENTS/CLAUDE prompt behavior. New work should use `/context-policy` because it supports source, skill, path, and MCP controls.

## Development

From this directory:

```bash
node --test --test-concurrency=1
```

After changing the local package, sync the OMP plugin bundle from `~/.omp/plugins` with the project package manager, then restart existing OMP sessions so extension registration reloads.
