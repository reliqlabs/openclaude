# OpenClaude

OpenClaude connects the first-party Claude Code CLI to OpenCode and Oh-My-Pi (omp) without passing Claude subscription credentials through the host harness. Use Claude Code either as a selectable model or as a persistent conversational worker behind host tools.

Claude runs in a manager-owned tmux session and receives turns through Anthropic's Channel protocol. Named workers and the OpenCode picker can use Claude Code's native tools; the omp picker instead captures exact host-tool calls for omp to approve and execute. Correlated replies return through a local MCP bridge. OpenClaude also surfaces Claude's tool activity, worktree, and official Claude.ai 5-hour and 7-day usage windows inside the host.

> [!IMPORTANT]
> OpenClaude is an independent plugin. It is not affiliated with, endorsed by, or sponsored by Anthropic, the OpenCode project, or Oh-My-Pi. Claude and Claude Code are trademarks of Anthropic PBC.

> [!WARNING]
> Custom Claude Channels are a research preview. Claude Code requires `--dangerously-load-development-channels server:openclaude`. OpenCode picker workers additionally require permissions bypass because a provider request cannot pause for Claude's native permission UI. Ordinary omp picker workers run in `manual` mode with every Claude-native tool explicitly disabled; omp remains the approval and execution authority for host tools.

## Features

- Persistent, multi-turn Claude Code sessions managed in tmux
- `openclaude/sonnet`, `openclaude/opus`, and `openclaude/fable` in the OpenCode and omp model pickers
- OpenCode and omp tools for starting, inspecting, messaging, and stopping named Claude workers
- Official two-way Channel messages; tmux output is never scraped as the conversation protocol
- Claude Code's normal file, shell, agent, skill, and MCP tools for named workers and the OpenCode picker
- Exact omp host-tool calls, choices, results, and multi-call continuations through an OMP-owned execution loop
- Native Claude permission relay for named workers, plus an explicit bypass mode
- Current-checkout, OpenClaude-managed, and Claude-native worktree modes
- Durable correlated requests, generation fencing, and one active request per worker
- Claude tool lifecycle and official subscription-limit status in the OpenCode TUI
- Loopback-only authenticated bridges and private runtime state

## Requirements

- macOS or Linux
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) 2.1.211 or newer; 2.1.216 is tested. Version 2.1.211 fixes nested project rules loading when project setting sources are disabled.
- A Claude.ai account that can use Channels; Team and Enterprise organizations must enable them
- A host harness: [OpenCode](https://opencode.ai) >=1.17.18 and <2, or [Oh-My-Pi](https://omp.sh) >=17.0.5 and <18
- [Bun](https://bun.sh) 1.2 or newer
- tmux and Git

Every teammate runs OpenClaude locally with their own Claude Code login and eligible seat. Do not share Claude account credentials, copy Claude authentication material into OpenCode, or expose one user's loopback provider as a shared team service. Team and Enterprise administrators must enable Channels for the organization.

Run the environment check after installation:

```sh
bunx @reliqlabs/openclaude doctor
```

## Install

Install the server and TUI plugin globally for your OpenCode user:

```sh
opencode plugin --global @reliqlabs/openclaude
```

Omit `--global` to install it only for the current project. OpenCode detects both package targets and updates its server and TUI configuration. Restart OpenCode after installation.

The standalone lifecycle CLI is optional. Install it when you want to start, inspect, attach to, or stop workers outside OpenCode:

```sh
bun add --global @reliqlabs/openclaude
openclaude doctor
```

For source development, see [CONTRIBUTING.md](./CONTRIBUTING.md).

## Choose a mode

Installing the plugin enables the named-worker tools with safe defaults. Model-picker mode is opt-in because every picker worker accepts Claude's development-Channel warning. OpenCode picker workers also accept permissions bypass; ordinary omp picker workers disable Claude-native tools and leave approval and execution to omp.

| Mode | Invocation | Best for |
|---|---|---|
| OpenCode model picker | Select `openclaude/sonnet`, `openclaude/opus`, or `openclaude/fable` in OpenCode | Let Claude Code own the complete turn with its native tools |
| omp model picker | Select an OpenClaude model in omp | Let Claude reason and request tools while omp approves and executes them |
| Worker tools | Ask a tool-capable OpenCode or omp model to call `claude_send`, `claude_wait`, or `claude_worker` | Delegate bounded work while another model remains the orchestrator |
| Standalone CLI | Run `openclaude start` and `openclaude send` | Automation, diagnostics, and direct worker lifecycle control |

### Named-worker tools

With the default plugin configuration, OpenCode receives four tools:

- `claude_worker` starts, lists, inspects, or stops workers.
- `claude_send` sends a turn and optionally waits for the response.
- `claude_wait` polls an asynchronous request.
- `claude_permission` allows or denies a native Claude permission request.

For example, ask a tool-capable OpenCode model:

> Use `claude_send` to ask worker `reviewer` to inspect the current diff with Sonnet, then summarize Claude's findings.

Named workers can use normal Claude permissions. When Claude requests a native tool permission, OpenClaude relays it through OpenCode's permission UI and delivers the authenticated, request-correlated decision back to that worker.

### OpenCode model picker

Enable picker mode in the server-side OpenCode config. `opencode plugin` reports the exact config path it updated; use the package entry it created and add these options:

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

Keep the TUI entry added by the installer as a plain package string; picker options belong only in the server config. `autoStart: false` prevents named-worker tools in this shared tuple from silently inheriting picker mode's bypass setting; start named workers explicitly with a safer permission mode.

Restart OpenCode, run `/models`, search for **OpenClaude (Claude Code)**, and select a Claude Code model. Headless use works too:

```sh
opencode run --model openclaude/sonnet "Inspect this repository and run its tests"
```

Picker mode creates a dedicated Claude session for each OpenCode session and model. It supports only OpenCode's writable `build` agent: `plan`, background, and custom agents can carry tool restrictions that cannot be enforced inside a bypassed Claude Code process, so they fail closed. OpenClaude forwards text system/developer instructions and visible user/assistant history when bootstrapping the worker, then sends only new turns while that transcript remains compatible. Reverting, editing, or incompatibly compacting the transcript causes OpenClaude to replace the picker worker and bootstrap a fresh Claude session. Configure `small_model` to use a non-OpenClaude model for background work.

Picker workers always share OpenCode's current checkout, including a linked worktree. Claude's native tools run inside Claude Code and appear in OpenClaude status; they are not represented as OpenCode-native tool calls. Responses currently stream heartbeats followed by one final text chunk. When the OpenCode plugin shuts down, it generation-fences and stops the picker workers it owns; their Claude session metadata remains available for a safe resume on the next OpenCode launch.

> [!CAUTION]
> Picker mode launches Claude with `--dangerously-skip-permissions`. Claude can read, modify, execute, and use credentials available to its operating-system account. The supported deployment is to run OpenCode, this plugin, and Claude together inside a per-project container or VM with minimal credential mounts and restricted network access. A Git worktree is not a security boundary. Host-level bypass is at your own risk, even for a trusted repository.

## Oh-My-Pi (omp)

omp loads OpenClaude as an extension module. Marketplace installs do not load extension modules, so use the npm or link path:

```sh
omp plugin install @reliqlabs/openclaude
# or, from a source checkout:
omp plugin link /path/to/openclaude
```

Restart omp. The four worker tools register with safe defaults, `/claude` shows worker status, and the footer shows the selected worker's phase plus the official 5-hour and 7-day usage windows. omp's own tool-approval flow gates each worker tool call; native Claude permission requests are additionally relayed through a confirmation dialog. In non-interactive omp modes (print, RPC, subagents) relayed permissions and risky launches are denied rather than silently allowed.

Named-worker options come from the environment: `OPENCLAUDE_WORKER`, `OPENCLAUDE_MODEL`, `OPENCLAUDE_PERMISSION_MODE`, `OPENCLAUDE_WORKTREE_MODE`, `OPENCLAUDE_WAIT_SECONDS`, `OPENCLAUDE_AUTO_START`, and `OPENCLAUDE_ACCEPT_DEVELOPMENT_CHANNEL_RISK`. See [docs/configuration.md](./docs/configuration.md).

### omp model picker

Picker mode is a single opt-in:

```sh
OPENCLAUDE_PICKER=1 omp
# or
omp --openclaude-picker
```

Ordinary picker workers run the real Claude Code CLI in `manual` permission mode with an explicitly empty native-tool set. Claude can reply or request one of the exact tools omp offered for that turn, but omp remains the sole validation, approval, and execution authority. Provider-owned workers auto-accept the research-preview Channel warning because they start without a terminal, so enabling picker mode is consent to that warning; it is not consent to Claude permissions bypass. omp shows a one-time notice on the first session. The `claude_*` named-worker tools keep their independently configured permission mode.

Select an OpenClaude model with `/switch` or `/models`; the provider registers `openclaude/sonnet`, `openclaude/opus`, and `openclaude/fable`. The provider runs in-process without a separate OpenCode-style broker; its Claude worker still uses OpenClaude's authenticated loopback Channel endpoint. Claude's progress replies stream as thinking output, final replies stream as text, and captured requests stream as normal omp tool-call events.

Main picker workers run in omp's current working directory. If you launch omp from your home directory it auto-switches to a temporary directory, so start omp inside the project you want Claude to work in. Provider-owned workers explicitly auto-accept Claude Code's first-run workspace-trust dialog for that directory; development-Channel consent alone never accepts workspace trust for a named worker.

The models expose thinking-effort levels (`low`, `medium`, `high`, `xhigh`, `max`) in omp's model selector. Changing the effort generation-fences Claude Code's `/effort` command and dispatches the turn only after that exact worker confirms it, so the selection drives Claude's real thinking budget rather than being cosmetic. The transcript-cursor rules match OpenCode picker mode: OpenClaude sends only new turns while the omp history stays compatible and replaces the worker with a fresh bootstrap when history diverges. Rendered AGENTS, generic-rule, custom-system, and WATCHDOG text is forwarded while omp's stock tool-loop boilerplate is replaced by OpenClaude's exact per-turn contract. Omp `rule://` and `skill://` descriptions are reference-only because Claude cannot resolve those internal URLs; put enforceable text in AGENTS, an always-applied rule, or the custom system prompt.

For each ordinary turn, OpenClaude sends Claude the exact omp tool names, descriptions, JSON Schemas, and `toolChoice`. Claude requests a tool through a capture-only MCP call; OpenClaude binds the request to that catalog and choice, then emits a standard omp tool call. omp validates the arguments, asks for approval where required, executes the tool, and supplies the result on a continuation of the same Claude worker. Claude can request at most one host tool per Claude turn, while omp can continue the loop for multiple sequential calls. Automatic, `none`, `any`/`required`, and named choices are enforced rather than treated as hints.

This bridge requires omp's native tool transport: set `tools.format` to `native`, or use `auto` only when it resolves to native, and do not set `PI_DIALECT`. Owned text dialects remove the structured catalog before invoking a custom provider; OpenClaude detects that configuration and fails the turn with an actionable error instead of accepting raw tool markup as prose.

The four `claude_*` extension tools are registered as essential, so omp keeps them in the directly offered catalog. When omp mounts discoverable custom or MCP tools behind `xd://`, OpenClaude preserves omp's trusted `read`/`write` device guidance; invocation goes through the offered `write` tool with the documented path, and omp still performs validation, approval, and execution.

OMP one-shot side requests and explicit `toolChoice: "none"` turns use a separate bounded lane with an empty host-tool catalog and no Claude-native tools. One-shot generations stop after the reply and reuse one serialized OpenClaude state slot per parent conversation. Other OMP roles can use the same host-tool bridge when their tools are present in the turn's catalog or exposed through omp's `xd://` device contract; specialized modes remain bounded by what omp actually offers in that context.

When an OpenClaude model is pinned as omp's advisor, it uses a separate read-only Claude worker in `plan` mode. omp's `advise`, `read`, `grep`, and `glob` grant maps to only Claude's `Read`, `Grep`, and `Glob` built-ins, strict MCP loading leaves only the OpenClaude reply channel, user/project/local filesystem customization discovery and auto memory are disabled, and any broader tool grant fails closed.

This is selective isolation, not Claude's `--safe-mode`: safe mode would also disable OpenClaude's explicitly supplied settings hook and MCP Channel. The source filter does not exclude Claude's managed policy tier or global `~/.claude.json`; managed settings can force hooks or plugins. Provider isolation therefore assumes the machine's Claude Code administrators and operating-system account are trusted; it is not a multi-tenant sandbox.

OpenClaude never reads, imports, or uses omp's Anthropic OAuth tokens. The real Claude Code CLI owns its own login, subscription requests, refresh flow, and usage limits. `openclaude doctor` only reports that omp has an active Anthropic credential entry and suggests disabling that provider; it does not copy the credential into OpenClaude.

## Direct CLI example

Start a named worker in the current checkout:

```sh
openclaude start reviewer \
  --cwd "$PWD" \
  --worktree current \
  --permission-mode manual
```

Claude may initially wait for project trust or Channel consent. Attach to its real terminal and answer the prompt:

```sh
openclaude attach reviewer
```

For unattended development-channel confirmation, opt in explicitly:

```sh
openclaude start reviewer \
  --cwd "$PWD" \
  --worktree current \
  --permission-mode manual \
  --accept-development-channel-risk
```

The two dangerous choices are separate: `--permission-mode bypass` controls Claude permissions, while `--accept-development-channel-risk` confirms the custom-Channel warning.

Send a turn synchronously or asynchronously:

```sh
openclaude send reviewer "Inspect the failing tests and fix the root cause"

openclaude send reviewer "Run the full migration" --no-wait --json
openclaude wait reviewer <request-id> --timeout 600
```

## Worktrees

`current` (default)
: Claude runs in the supplied directory. From an OpenCode tool this is OpenCode's current checkout, including an OpenCode-owned linked worktree.

`external`
: OpenClaude creates a linked Git worktree under its private runtime root, or at `--worktree-path`, from `HEAD` or `--base-ref`. OpenCode can use the deterministic path too.

`claude`
: Claude Code receives `--worktree <name>` and owns worktree creation. OpenClaude discovers its actual path and branch from Claude's status-line data.

OpenClaude never removes a worktree or branch when stopping a worker. A resumed worker is restricted to its original project and launch context. To reuse a name with different settings, use `--fresh --replace`; unfinished prior work is marked failed rather than replayed.

## Usage limits and status

OpenClaude reads Claude's official status-line JSON. It does not scrape `/usage`, OAuth tokens, tmux text, or private Anthropic endpoints. After the first Claude API response, status can include the Claude.ai five-hour and seven-day windows:

```text
reviewer: idle · Claude Sonnet
  limits: 5h 31% used (resets 2:00 PM)
          7d 42% used (resets Friday 9:00 AM)
```

Use `openclaude status`, `claude_worker status`, or the OpenCode prompt/sidebar widget. Claude may report percentages over 100 after a session limit is reached; OpenClaude preserves the reported value and reset time.

When Claude rejects a turn because of a subscription limit, OpenClaude records a durable failed reply and releases the worker. Picker mode maps the failure to a provider rate-limit error while retaining usage status for the TUI.

## Runtime data and security

Worker state lives under `${XDG_STATE_HOME:-~/.local/state}/openclaude/` or `OPENCLAUDE_HOME`. Directories use mode `0700`; tokens and state files use `0600`. Prompts, replies, worker metadata, and bounded hook events are stored there to support recovery and correlation.

Hook tool inputs are omitted by default. `OPENCLAUDE_LOG_TOOL_INPUTS=1` enables bounded, key-redacted previews for local debugging, but command strings and values can still contain secrets.

Read [SECURITY.md](./SECURITY.md) before enabling bypass mode or processing untrusted repositories.

## CLI reference

```text
openclaude start <worker> [options]
openclaude send <worker> <message...> [--timeout 120]
openclaude wait <worker> <request-id> [--timeout 120]
openclaude request <worker> <request-id> [--json]
openclaude status [worker] [--json]
openclaude list [--json]
openclaude attach <worker>
openclaude allow|deny <worker> <permission-id>
openclaude stop <worker>
openclaude doctor [--json]
```

Run `openclaude help` for every start flag. The complete plugin option table is in [docs/configuration.md](./docs/configuration.md); operational recovery is covered by [docs/troubleshooting.md](./docs/troubleshooting.md).

## Current constraints

- Channels remain a Claude research preview, and consent is required on each worker launch.
- A worker accepts one active request at a time so Claude cannot combine queued Channel events into a single turn.
- Delivery has no separate Channel acknowledgment. A correlated terminal reply becomes authoritative only when Claude's matching Stop hook confirms that its agent loop ended.
- A named-worker `send` or `wait` timeout does not cancel Claude. Continue waiting or stop the worker explicitly. Picker cancellation instead replaces its dedicated worker after a short retry grace to avoid conversation drift.
- Project-trust and MCP-server consent dialogs require attaching to the tmux session.
- Exact usage data is available only for Claude.ai subscribers after an API response.
- Picker user turns currently support text only. OpenCode attachments, tool-result messages, and native tool blocks are not forwarded; omp text tool results from captured calls are forwarded to the same Claude worker for continuation.
- Changing the picker model creates another Claude session and can consume additional allowance. Picker mode supports only OpenCode's `build` agent; route `plan`, custom agents, and OpenCode's `small_model` to non-OpenClaude models.
- Windows is not supported because the runtime currently requires tmux and POSIX filesystem permissions.

## Prior art

- [claude-channel-cli](https://github.com/aaronn/claude-channel-cli) provides a generic agent-to-Claude Channel transport.
- [Agent Bridge](https://github.com/raysonmeng/agent-bridge) provides a Claude/Codex daemon and broader bridge architecture.
- [opencode-claude-code-plugin](https://github.com/khalilgharbaoui/opencode-claude-code-plugin) exposes `claude --print`/PTY as an OpenCode provider.

OpenClaude's provider facade and named-worker tools share one Channel transport rather than parsing terminal or `--print` output.

## License

MIT. See [LICENSE](./LICENSE). The packed TUI contains a small OpenTUI Solid runtime slice; its notices are in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
