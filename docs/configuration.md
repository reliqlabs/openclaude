# Configuration

OpenClaude can expose named-worker tools, model-picker entries, or both. Named workers preserve Claude conversations and can relay normal Claude permissions. OpenCode picker entries let Claude Code run its native tools and therefore require permissions bypass. Ordinary omp picker entries disable Claude-native tools and capture exact host-tool requests for omp to approve and execute.

## Install layout

Run the installer from the package:

```sh
opencode plugin --global @reliqlabs/openclaude
```

The installer reports the server and TUI configuration files it changed. OpenCode loads these surfaces separately:

- the server entry provides tools and, when enabled, the model provider;
- the TUI entry provides the prompt and sidebar status widget.

Put option tuples only in the server configuration. Keep the TUI package entry as the plain package string created by the installer. Restart OpenCode after changing either file.

The package name and repository in project metadata are intended release identifiers. Confirm that the npm package and GitHub repository are controlled by the maintainers before relying on a registry installation.

## OpenCode plugin options

Unknown keys and invalid values stop plugin initialization instead of being ignored.

| Option | Type and range | Default | Effect |
| --- | --- | --- | --- |
| `worker` | non-empty string | stable cwd-derived id | Default named worker used by OpenCode tools. The derived id combines a directory slug and path hash. |
| `autoStart` | boolean | `true` | Lets `claude_send` start an absent or offline named worker. Set `false` when worker lifecycle must be explicit. |
| `permissionMode` | `manual`, `acceptEdits`, `auto`, `plan`, or `bypass` | Claude default | Sets Claude's native permission mode for workers started by the plugin. `bypass` uses `--dangerously-skip-permissions`. |
| `model` | non-empty string | Claude default | Claude Code model name or alias for named workers. A picker selection overrides this for its own worker. Availability depends on the Claude account and CLI. |
| `worktreeMode` | `current`, `external`, or `claude` | `current` | Chooses the checkout used when a named worker is started automatically. Picker workers always use `current`. |
| `waitSeconds` | number from 0 through 1800 | `120` | Named-tool wait time. `0` submits asynchronously and returns a request id. It does not limit Claude's execution time. |
| `acceptDevelopmentChannelRisk` | boolean | `false` | Allows unattended confirmation of Claude's research-preview custom-Channel warning. This is separate from tool permission mode. |
| `picker` | boolean | `false` | Registers the `openclaude` model provider. Requires both bypass mode and development-Channel consent. |
| `pickerWaitSeconds` | number from 1 through 7200 | `1800` | Maximum time an individual picker turn waits for its correlated Claude reply. |

### Named-worker configuration

This configuration enables the four worker tools with a fixed default worker and explicit lifecycle:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    [
      "@reliqlabs/openclaude",
      {
        "worker": "reviewer",
        "autoStart": false,
        "model": "sonnet",
        "worktreeMode": "current",
        "permissionMode": "manual",
        "waitSeconds": 120
      }
    ]
  ]
}
```

Start the worker with `claude_worker`, attach if Claude requests project trust or Channel consent, then use `claude_send`. Native Claude permission prompts are presented through OpenCode and can also be answered with `claude_permission`.

### Picker and named workers together

Enabling picker mode does not remove the worker tools:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    [
      "@reliqlabs/openclaude",
      {
        "picker": true,
        "pickerWaitSeconds": 1800,
        "autoStart": false,
        "permissionMode": "bypass",
        "acceptDevelopmentChannelRisk": true,
        "worktreeMode": "current",
        "model": "sonnet",
        "waitSeconds": 120
      }
    ]
  ]
}
```

Picker initialization fails unless `permissionMode` is `bypass` and `acceptDevelopmentChannelRisk` is `true`. Picker workers always run in OpenCode's current checkout, including an OpenCode-owned linked worktree. They are dedicated to a session and model and cannot be addressed through `claude_send`. Picker mode accepts only OpenCode's writable `build` agent. It rejects `plan`, background, and custom agents because their tool restrictions cannot be enforced inside a bypassed Claude Code process. Text system/developer instructions are included when the Claude session is bootstrapped.

`permissionMode` is shared by the tool and picker surfaces in one plugin tuple. Consequently, named workers auto-started from this tuple would also inherit bypass. The example sets `autoStart: false`; start named workers explicitly with `permission_mode: "manual"` (or another non-bypass mode) when you want picker models and permissioned workers together.

> [!CAUTION]
> Picker mode grants Claude standing permission to read, modify, execute, and use credentials available to its operating-system account. For untrusted repositories, prompts, dependencies, or MCP servers, run OpenCode, OpenClaude, and Claude together inside a per-project container or VM with minimal mounts and restricted network access. A worktree is not a security boundary.

The default picker models are `openclaude/sonnet`, `openclaude/opus`, and `openclaude/fable`. These are Claude Code aliases, not API keys routed through OpenCode. Changing the picker model creates a distinct Claude session and can consume additional allowance. Configure OpenCode's `plan` agent and `small_model` to non-OpenClaude models; unsupported lanes fail closed.

## Oh-My-Pi (omp)

omp loads the same worker runtime through an extension module (`dist/omp/extension.js`, declared under the package's `omp.extensions` manifest key). Install with `omp plugin install @reliqlabs/openclaude` or `omp plugin link <checkout>`; marketplace installs do not load extension modules.

omp has no per-plugin options tuple, so configuration comes from the environment, validated at extension load with the same rules as the OpenCode options:

| Variable | Maps to | Notes |
| --- | --- | --- |
| `OPENCLAUDE_WORKER` | `worker` | |
| `OPENCLAUDE_AUTO_START` | `autoStart` | `1/0/true/false` |
| `OPENCLAUDE_PERMISSION_MODE` | `permissionMode` | |
| `OPENCLAUDE_MODEL` | `model` | |
| `OPENCLAUDE_WORKTREE_MODE` | `worktreeMode` | |
| `OPENCLAUDE_WAIT_SECONDS` | `waitSeconds` | |
| `OPENCLAUDE_ACCEPT_DEVELOPMENT_CHANNEL_RISK` | `acceptDevelopmentChannelRisk` | worker tools only; provider-owned workers accept it explicitly |
| `OPENCLAUDE_PICKER` | `picker` | `--openclaude-picker` is equivalent; single opt-in. Like omp, any `--openclaude-picker=<value>` spelling means enabled; tokens after `--` do not. |
| `OPENCLAUDE_PICKER_WAIT_SECONDS` | `pickerWaitSeconds` | |

Differences from the OpenCode plugin:

- The four worker tools are identical and register as essential, keeping them in omp's direct provider catalog rather than behind tool discovery. omp's own approval flow gates each call; risky named-worker launches (bypass, replace, external paths, development-Channel consent) additionally require an interactive confirmation dialog. Without an interactive surface (print, RPC, subagents) those launches fail and relayed Claude permissions are denied.
- Picker mode registers the provider in-process via omp's `registerProvider` with a custom stream handler; there is no loopback HTTP broker in omp mode. Progress replies stream as thinking output, final replies as text, and captured calls as omp tool-call events.
- Picker mode is a single opt-in: `OPENCLAUDE_PICKER=1` (or `--openclaude-picker`) registers the provider. Ordinary provider workers run in `manual` permission mode with `--tools ""`; Claude-native tools cannot bypass omp's tool policy. All provider workers accept the research-preview Channel warning because they auto-start unattended. This never changes the named-worker tools' permission mode. omp shows a one-time notice on the first session. On a plain `omp` with no picker setting, the `openclaude` models do not appear (the worker tools still do); this is by design.
- OpenClaude forwards rendered AGENTS, always-applied generic-rule, custom-system, and WATCHDOG text into picker/advisor prompts while replacing omp's rendered tool-loop boilerplate with an exact per-turn contract. Domain-rule and skill descriptions containing `rule://` or `skill://` are reference-only because Claude cannot resolve omp's internal URLs; use AGENTS, an always-applied rule, or custom system text when the full instruction must be enforceable.
- For ordinary turns, the contract contains exactly the tools in omp's context—their names, descriptions, JSON Schemas, and `toolChoice`. Claude can request one through a capture-only MCP call. OpenClaude authenticates it against that contract and emits a standard omp tool call; omp validates, approves, executes, and appends the result before continuing the same Claude worker. One host call is allowed per Claude turn, and omp can continue the loop for multiple sequential calls. Automatic, `none`, `any`/`required`, and named choices are enforced.
- The bridge requires `tools.format: native`, or `tools.format: auto` when it resolves to native, with `PI_DIALECT` unset. OMP's owned text dialects remove the structured catalog before calling a custom provider; OpenClaude rejects that configuration as `unsupported_tool_dialect` rather than silently treating raw tool markup as a final answer.
- OMP one-shot `:side:` requests and `toolChoice: "none"` use a separate bounded lane with an empty host-tool catalog and no Claude-native tools. The ordinary lanes use strict MCP configuration, empty user/project/local setting sources, and disabled auto memory. One-shot generations stop after their reply and reuse one serialized state slot per parent conversation, bounding runtime metadata.
- Discoverable custom and MCP tools can be mounted by omp behind `xd://`. OpenClaude preserves omp's trusted `read`/`write` device guidance; invocation goes through the offered `write` tool with the documented device path, and omp remains responsible for resolving, validating, approving, and executing that request.
- `/claude [worker]` shows a project-scoped status report; the footer status line shows the selected worker phase and official usage windows.
- OpenClaude never reads, imports, or uses omp's Anthropic OAuth tokens. The real Claude Code CLI owns its login, subscription traffic, token refresh, and usage limits. `openclaude doctor` queries only whether an active omp Anthropic credential entry exists and suggests `disabledProviders: [anthropic]` in omp's settings.

Known limitation: omp runs custom-provider replies through a leaked-thinking healer that can move reasoning-style markup (`<think>` tags, ```thinking fences) out of the visible text. When a picker reply contains such markup, the stored message no longer matches OpenClaude's transcript cursor, so the next turn replaces the worker and re-bootstraps once. This is a rare, self-correcting extra worker launch, not a failure.

### omp advisor

An OpenClaude model can act as omp's advisor (the `--advisor` runtime that reviews each turn and injects notes). The intended setup is a cheap main model plus a Claude advisor: run your usual cheap model, pin an OpenClaude model as the advisor, and each turn Claude reviews the session and may inject one note.

```yaml
# omp settings.yml (advisor role)
modelRoles:
  advisor: openclaude/sonnet
```

or per-advisor in `WATCHDOG.yml`:

```yaml
advisors:
  - name: default
    model: openclaude/sonnet
```

Then enable the advisor (`--advisor` or `/advisor`). Requirements: picker mode must be enabled so the provider is registered (`OPENCLAUDE_PICKER=1`); omp never auto-selects an OpenClaude model as advisor, so it must be pinned.

How it works: the advisor is a full agent that emits notes by calling omp's `advise` tool. OpenClaude detects an advisor turn from the stock advisor policy plus that tool grant, drives a dedicated read-only Claude worker (separate from any main picker worker and keyed to the advisor's session), sends it the review batch, and turns Claude's reply into an `advise` note (`nit`/`concern`/`blocker`), or ends silently when Claude has nothing to add. The worker uses Claude `plan` permission mode, strict MCP configuration, no user/project/local setting sources, and disabled auto memory. omp grants for `advise`, `read`, `grep`, and `glob` map only to Claude's `Read`, `Grep`, and `Glob` built-ins; an empty read grant disables all Claude built-ins, and any unsupported broader grant fails closed. Each reviewed turn is a Claude Code turn against your subscription, so advisor mode spends 5h/7d window per primary turn; that is the cost of a per-turn reviewer and is why the cheap-main + Claude-advisor pairing is the intended shape rather than Claude advising Claude.

`--setting-sources ""` excludes user, project, and local filesystem settings, instructions, rules, skills, agents, plugins, and hooks. It does not exclude Claude's managed policy tier, global `~/.claude.json`, or OpenClaude's explicit `--settings` hook; auto memory is disabled separately, and strict MCP configuration retains only the explicit reply Channel. Claude's broader `--safe-mode` is intentionally not used because it disables that hook and Channel too. Managed settings can define hooks and force-enable plugins, so the provider boundary assumes the Claude Code administrator and host OS account are trusted. Use a separate filesystem/container boundary for mutually untrusted tenants.

### omp tool-calling scope

The ordinary omp provider uses host-tool capture, not Claude-native tool mapping. Any role using omp's normal provider loop can call the tools present in that turn's exact catalog, including extension tools; discoverable devices follow omp's preserved `xd://` `read`/`write` guidance, with invocation through the offered `write` tool. Specialized modes remain bounded by the catalog and instructions omp supplies for their context. Text tool results are sent in full on the immediate continuation, while older results are represented by bounded previews plus identity digests so transcript reuse remains stable.

The advisor is intentionally different. It runs a dedicated `plan` worker with a fixed read-only Claude-native allowlist and synthesizes omp's `advise` output from Claude's review. It does not use the generic host-tool capture path.

## Named-worker tools

`claude_worker` accepts `start`, `status`, `list`, and `stop` actions. A start can override:

- `worker`, `model`, `permission_mode`, and `worktree_mode`;
- `worktree_name` for Claude-native worktrees;
- `worktree_path` for OpenClaude-managed external worktrees;
- `fresh` to avoid resuming Claude session metadata;
- `replace` to replace an existing worker process; and
- `accept_development_channel_risk` to confirm the preview warning.

Risky start arguments are still subject to OpenCode's tool permission UI. Worker names from another project are not exposed or reused.

`claude_send` accepts `prompt`, `worker`, `wait_seconds`, `start_if_missing`, and `permission_mode`. `claude_wait` takes a worker, request id, and optional wait. `claude_permission` allows or denies a specific pending permission id. Bypass workers do not produce relayable permission requests.

Only one request is active per worker. A named-worker wait timeout returns control but does not cancel the Claude turn.

## Worktree modes

`current`
: Uses the directory supplied by OpenCode or `--cwd`. This is the right choice when OpenCode already created a linked worktree.

`external`
: Creates a linked Git worktree under OpenClaude's runtime root by default. The direct CLI can select `--worktree-path` and `--base-ref`; the worker tool can select `worktree_path`. OpenClaude owns creation, but it never removes the worktree or branch automatically.

`claude`
: Passes `--worktree <name>` to Claude Code. Claude owns creation, and OpenClaude learns the resulting path and branch from status-line data.

Stopping a worker preserves every worktree and branch. Inspect and remove them with Git only after reviewing and committing or exporting any wanted changes.

## Direct CLI

Use `openclaude help` as the executable reference. Common lifecycle commands are:

```sh
openclaude start reviewer --cwd "$PWD" --worktree current --permission-mode manual
openclaude attach reviewer
openclaude send reviewer "Review the current diff"
openclaude send reviewer "Run the test suite" --no-wait --json
openclaude wait reviewer <request-id> --timeout 600
openclaude status reviewer --json
openclaude stop reviewer
```

Start supports `--worktree current|external|claude`, `--worktree-name`, `--worktree-path`, `--base-ref`, `--model`, `--permission-mode`, `--bypass-permissions`, `--accept-development-channel-risk`, `--fresh`, and `--replace`.

For `send`, omit the message or pass `-` to read it from standard input. A blocking `send` or `wait` exits with status 1 for a failed Claude request and status 2 when the wait expires while the request remains active. `--no-wait` reports successful submission and returns the request id.

## Runtime environment

| Variable | Purpose |
| --- | --- |
| `OPENCLAUDE_HOME` | Overrides the complete OpenClaude state root. Useful for isolated tests and containers. |
| `XDG_STATE_HOME` | Changes the parent of the default `openclaude` state directory when `OPENCLAUDE_HOME` is unset. |
| `OPENCLAUDE_LOG_TOOL_INPUTS=1` | Includes bounded, key-redacted hook input previews for diagnosis. Values and command strings can still contain secrets. |

`OPENCLAUDE_WORKER_ID`, `OPENCLAUDE_GENERATION`, and `OPENCLAUDE_PERMISSION_RELAY` are manager-controlled implementation variables. Do not set them in user configuration.

Runtime directories are created with mode `0700`, and tokens and state files with mode `0600`. Prompts and replies are deliberately durable so interrupted callers can recover correlated results. Choose an encrypted and access-controlled state volume when that data is sensitive.
