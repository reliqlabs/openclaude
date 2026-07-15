# Configuration

OpenClaude can expose named-worker tools, model-picker entries, or both. Named workers preserve Claude conversations and can relay normal Claude permissions. Picker entries behave like OpenCode models and therefore require Claude permissions bypass.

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

## Plugin options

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
