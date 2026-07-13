# OpenClaude

OpenClaude gives OpenCode two complementary ways to use a persistent, conversational Claude Code session without routing Claude subscription credentials through OpenCode. Claude can be selected directly from OpenCode's model picker, or delegated to through OpenCode tools while another model remains the orchestrator. In both modes Claude runs as the first-party CLI in tmux, receives turns through Anthropic's official Channel protocol, uses its normal tools, and replies through a correlated MCP tool.

It also surfaces Claude's native tool activity, worktree location, and official Claude.ai 5-hour and 7-day usage windows inside OpenCode.

> [!WARNING]
> Custom Claude Channels are still a research preview. Claude requires `--dangerously-load-development-channels server:openclaude`. OpenClaude can confirm that warning for unattended starts only when you explicitly opt in.

## What works

- Persistent, multi-turn Claude sessions in manager-owned tmux sessions
- Selectable `openclaude/sonnet`, `openclaude/opus`, and `openclaude/fable` models in OpenCode
- Official two-way `claude/channel` messages; tmux output is never scraped as the conversation protocol
- Normal Claude Code `Read`, `Edit`, `Write`, `Bash`, agent, skill, and MCP tool use
- One durable, correlated request at a time per worker, with progress/final/question/error replies
- `current`, OpenClaude-managed `external`, and Claude-native worktree modes for direct/tool workers
- Normal Claude permissions with authenticated native permission relay for direct/tool workers
- Explicit `bypass` mode using Claude's own `--dangerously-skip-permissions`
- Tool lifecycle visibility through read-only Claude hooks
- Real Claude.ai subscription limit status from Claude's official status-line JSON
- Separate OpenCode server and TUI plugin entries
- CLI lifecycle and diagnostic commands

## Architecture

```text
OpenCode /models ── authenticated loopback model adapter ── session-owned worker ─┐
OpenCode tools ───────────────────────────────────────────── named worker ─────────┼─ Claude Channel MCP ─ Claude Code in tmux
OpenCode TUI status / openclaude CLI ───────── private worker registry ────────────┘
```

Each worker has a private runtime directory under `~/.local/state/openclaude/workers/<id>/`. Its API bearer token is stored separately with mode `0600`; the endpoint binds to an ephemeral loopback port. The model adapter uses another random loopback bearer held only in the OpenCode plugin process. Requests and replies are persisted before delivery. Hook tool inputs are omitted by default.

## Requirements

- Claude Code 2.1.196 or newer (2.1.206 tested). OpenClaude relies on prompt-correlated hooks added in this range.
- A Claude.ai login that can use Channels; Team/Enterprise organizations must enable them
- OpenCode 1.17.18 or newer for the optional OpenCode plugins
- Bun 1.2 or newer
- tmux and Git

## Build

```sh
cd /Users/mvid/Development/reliq/openclaude
bun install
bun run verify
```

The CLI is then available at `./dist/cli.js`. To put it on your PATH during development:

```sh
bun link
```

## Start a worker directly

Share the current directory or an OpenCode-owned worktree:

```sh
openclaude start app \
  --cwd "$PWD" \
  --worktree current \
  --permission-mode bypass \
  --accept-development-channel-risk
```

The two dangerous choices are intentionally separate:

- `--permission-mode bypass` passes Claude's documented `--dangerously-skip-permissions` flag and disables remote permission relay.
- `--accept-development-channel-risk` confirms Claude's custom-Channel warning inside the manager-owned tmux pane. Without it, attach and confirm manually with `openclaude attach app`.

For a permissioned worker, omit both flags or select `manual`, `acceptEdits`, `auto`, or `plan`. Pending native Claude permission prompts appear in status and can be answered once with `openclaude allow` or `openclaude deny`.

Send a turn:

```sh
openclaude send app "Inspect the failing tests and fix the root cause"
```

Or submit asynchronously:

```sh
openclaude send app "Run the full migration" --no-wait
openclaude wait app <request-id> --timeout 600
```

## Worktrees

`--worktree current`
: Launches in the supplied `--cwd`. From an OpenCode tool this is `context.directory`, so an OpenCode-owned linked worktree is shared automatically. This is the default.

`--worktree external`
: OpenClaude creates a linked Git worktree under its runtime root (or `--worktree-path`) from `HEAD` (or `--base-ref`). This is useful when OpenClaude owns the isolation but OpenCode also needs the deterministic path.

`--worktree claude`
: Launches Claude with `--worktree <name>`. Claude owns worktree creation and cleanup behavior; its actual path and branch are discovered from status-line JSON.

OpenClaude never removes a worktree or branch when stopping a worker.

A resumed worker is restricted to its original project and worktree mode/path. To reuse a worker name in a different launch context, start it with `--fresh --replace`; OpenClaude will fail any unfinished old request rather than replaying it and risking duplicate tool actions.

## Install in OpenCode

After building, run this from the repository where you use OpenCode:

```sh
opencode plugin /Users/mvid/Development/reliq/openclaude
```

OpenCode detects the two package exports and updates the project's server and TUI config files. With the tested 1.17.19 install these were `.opencode/opencode.json` and `.opencode/tui.json`; an existing `.jsonc` config is reused. Restart OpenCode after installation.

For your likely bypassed-worker setup, configure the server entry with options equivalent to:

```jsonc
{
  "plugin": [
    [
      "/Users/mvid/Development/reliq/openclaude",
      {
        "picker": true,
        "pickerWaitSeconds": 1800,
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

The TUI entry remains a plain file plugin:

```jsonc
{
  "plugin": [
    "/Users/mvid/Development/reliq/openclaude"
  ]
}
```

`picker: true` dynamically registers the three `openclaude/*` models. Picker mode requires `permissionMode: "bypass"` and `acceptDevelopmentChannelRisk: true`: those settings are standing consent for both Claude's permissions bypass and its development-Channel warning. `pickerWaitSeconds` defaults to 1800 and accepts 1–7200 seconds.

If an OpenCode model using the worker tools tries to escalate to bypass mode, accept the Channel warning, replace a worker, or select an arbitrary worktree path through tool arguments without that standing consent, OpenCode asks for permission first.

## Two OpenCode modes

Enabling picker mode does not remove the worker tools.

| Mode | How to invoke it | Best for |
|---|---|---|
| Model picker | Select `openclaude/sonnet`, `openclaude/opus`, or `openclaude/fable` in `/models` | Letting Claude Code drive the whole turn with its own native tools |
| Worker tools | Keep another OpenCode model selected and ask it to call `claude_send`, `claude_wait`, or `claude_worker` | Delegating bounded work while OpenCode remains the orchestrator |

### Model picker

Restart OpenCode, run `/models`, search for **OpenClaude (Claude Code)**, and select **Claude Code Sonnet**, **Claude Code Opus**, or **Claude Code Fable**. The same models are available headlessly:

```sh
opencode run --model openclaude/sonnet "Inspect this repository and run its tests"
```

To make Sonnet the project default, add this top-level setting to `.opencode/opencode.json` (it is distinct from the plugin option named `model`):

```jsonc
"model": "openclaude/sonnet"
```

OpenCode also uses its top-level `small_model` for automatic work such as session titles. Pointing that at an already configured lightweight non-OpenClaude model avoids spending Claude allowance and creating a persistent Claude worker just to name a session. For example, this installation uses:

```jsonc
"small_model": "openai/gpt-5.3-codex-spark"
```

OpenClaude creates a dedicated Claude session for each OpenCode session, selected Claude model, and OpenCode agent lane. It sends only new turns while the OpenCode transcript still matches that Claude session. If visible history is reverted, edited, or compacted incompatibly, OpenClaude replaces the picker worker and bootstraps a fresh Claude session from the visible user/assistant transcript.

Picker workers always share OpenCode's current checkout. That includes a linked worktree when OpenCode itself was started inside one. Picker mode is bypass-only because a model-provider request cannot pause for native permission relay.

Claude's Read/Edit/Bash/MCP/agent tools run inside Claude Code. Their lifecycle is recorded for `claude_worker status`, while the TUI shows worker state and usage limits; they are not emitted as OpenCode-native tool calls. Picker responses currently support text only and stream heartbeats followed by one final content chunk rather than token-by-token output.

### Worker tools

Keep any tool-capable OpenCode model selected and ask it to delegate, for example:

> Use `claude_send` to ask worker `reviewer` to inspect the current diff with Sonnet, then return Claude's findings.

OpenCode gains these tools:

- `claude_worker`: start, list, inspect, or stop workers
- `claude_send`: send a conversational turn and optionally wait for the answer
- `claude_wait`: poll an asynchronous request
- `claude_permission`: explicitly allow or deny one native Claude permission request

These named workers can use relayed permissions or explicit bypass, and can run in `current`, OpenClaude-managed `external`, or Claude-native worktrees. They are intentionally separate from model-picker sessions; `claude_send` refuses to target a picker-owned worker.

The TUI shows compact worker and usage state next to the session prompt and details in the compositional sidebar content slot. For picker sessions it follows the worker belonging to the currently visible OpenCode session.

## Usage and limit status

OpenClaude does not scrape `/usage`, OAuth tokens, tmux text, or private Anthropic endpoints. Each worker gets a dedicated Claude status-line collector. For Claude.ai Pro/Max, Claude publishes these fields after the first API response:

```json
{
  "rate_limits": {
    "five_hour": { "used_percentage": 101, "resets_at": 1783971000 },
    "seven_day": { "used_percentage": 42, "resets_at": 1784487600 }
  }
}
```

The observed percentage can exceed 100 when a session limit has already been reached. `openclaude status`, the OpenCode prompt slot, and sidebar preserve the reported value and reset timestamp. These are subscription windows, not API-key per-minute headers.

When Claude rejects a turn because of a session limit, its `StopFailure` hook is converted into a durable failed reply and the worker is released instead of remaining permanently busy. Picker mode maps subscription rate limits to a provider error while retaining the official 5-hour and 7-day status for the TUI.

## Tool events

The worker settings add bounded synchronous logging hooks for session, native tool, message, stop, failure, and cwd-change events. Each command hook has a 10-second timeout. OpenCode status shows recent tool names and phases. Claude's built-in tools still execute entirely inside Claude Code; they do not masquerade as OpenCode-native tool calls.

Tool arguments are not stored. For local debugging only, start or replace a worker with `OPENCLAUDE_LOG_TOOL_INPUTS=1` to retain bounded, key-redacted previews. Commands and file contents can still contain secrets in values, so leave this disabled for normal use.

`AskUserQuestion` is blocked with instructions to use the Channel reply tool so a detached worker cannot wait forever on its own terminal UI.

## CLI reference

```text
openclaude start <worker> [options]
openclaude send <worker> <message...> [--timeout 120]
openclaude wait <worker> <request-id> [--timeout 120]
openclaude status [worker] [--json]
openclaude list [--json]
openclaude attach <worker>
openclaude allow|deny <worker> <permission-id>
openclaude stop <worker>
openclaude doctor [--json]
```

Run `openclaude help` for all start flags.

## Current constraints

- Channels are a Claude research preview and the development consent is required on every worker launch.
- A worker accepts one active request at a time. This deliberately avoids Claude combining queued Channel events into one turn.
- Delivery to Claude has no protocol acknowledgment; the reply tool is the authoritative completion acknowledgment.
- A direct/tool `send` or `wait` timeout does not interrupt Claude or free the active turn. Continue with `claude_wait`/`openclaude wait`, or explicitly stop the worker if cancellation is required. A picker timeout or cancellation instead stops and marks its dedicated worker for a fresh session to prevent conversation drift; cancellation allows a brief reconnect grace so an OpenCode transport retry can reattach to the same durable turn.
- Project trust and MCP-server consent dialogs cannot use permission relay. Attach to the worker for those.
- Exact usage data appears only for Claude.ai subscribers and only after the first API response.
- Progress and tool events are hook summaries; the final reply tool remains the source of truth.
- Picker mode ignores system/tool-result messages and attachments, uses the current worktree only, and returns final text rather than OpenCode-native tool blocks.
- Changing picker model or OpenCode agent lane creates another Claude session. Auxiliary lanes can therefore consume Claude allowance unless OpenCode's `small_model` routes them elsewhere.

## Prior art

The closest existing project is [claude-channel-cli](https://github.com/aaronn/claude-channel-cli), which already provides a strong generic agent-to-Claude Channel transport. [Agent Bridge](https://github.com/raysonmeng/agent-bridge) provides a mature Claude/Codex daemon, with OpenCode listed as a future adapter. [`opencode-claude-code-plugin`](https://github.com/khalilgharbaoui/opencode-claude-code-plugin) integrates `claude --print`/PTY as an OpenCode provider rather than using Channels.

OpenClaude's provider facade and named-worker tools are both backed by the same Channel transport rather than `--print` output or terminal scraping. Its other differentiators are the OpenCode TUI integration, managed tmux lifecycle, three direct/tool worktree modes, official usage status, tool hooks, explicit bypass mode, and native Channel permission relay.

## Development

```sh
bun run check
bun test
bun run build
bun run verify
```

The tests start the real MCP Channel server against a fake Claude MCP client and verify authentication, concurrent admission/replies, prompt correlation, permission relay, rate-limit reconciliation, stale-generation fencing, and transport-close recovery without consuming Claude quota. Picker broker tests cover authentication, model/agent isolation, retries, incremental transcript synchronization, reset behavior, streaming, limits, and provider metadata with a fake worker runtime. Separate tests cover lifecycle locking, resume safety, external worktrees, status preservation, and session-aware TUI worker selection.
