# Troubleshooting

Start with the built-in diagnostic and worker state:

```sh
openclaude doctor
openclaude status --json
openclaude list --json
```

`doctor` checks Bun, Claude Code, tmux, Git, installed OpenCode/omp host versions, the supported Claude version, Claude authentication, and runtime-directory access. Its omp credential advisory follows `OMP_PROFILE`/`PI_PROFILE`, `PI_CODING_AGENT_DIR`, and OMP's migrated `XDG_DATA_HOME` layout rather than assuming the default database. JSON output is useful for local inspection, but redact paths, account details, prompts, replies, tokens, and tool inputs before sharing it.

## Plugin or models do not appear

Run the package installer again and read the exact server and TUI paths it reports:

```sh
opencode plugin --global @reliqlabs/openclaude
```

Confirm that the server entry contains `@reliqlabs/openclaude`, that the TUI entry is a plain package string, and restart OpenCode. Picker options belong only in the server configuration. The named-worker tools appear with default options; `/models` entries appear only when `picker: true` is set.

If initialization reports an unknown or invalid option, compare the tuple with the table in [configuration.md](./configuration.md). OpenClaude deliberately rejects misspelled keys.

## Picker initialization refuses to start

Picker mode requires all three settings:

```jsonc
{
  "picker": true,
  "permissionMode": "bypass",
  "acceptDevelopmentChannelRisk": true
}
```

This is a safety constraint, not an authentication workaround. Picker providers cannot present native Claude permission prompts during a model turn. For untrusted input, use picker mode only when the entire OpenCode and Claude process tree is inside a disposable container or VM. A worktree alone is not sufficient isolation.

## A worker is offline or never comes online

Inspect its real terminal:

```sh
openclaude attach <worker>
```

Claude may be waiting for first-run project trust, a custom-Channel warning, an MCP-server consent dialog, login, or an update. Project-trust and MCP consent cannot be answered through the Channel relay. Complete the prompt in tmux, detach, and check `openclaude status` again.

If the tmux session is live but the Channel bridge is offline, inspect it before replacing anything. To restart while retaining the recorded Claude session, use `--replace`. Use `--fresh --replace` only when you intentionally want a new Claude session; an unfinished previous request is marked failed rather than replayed.

Do not delete the runtime directory to solve a worker startup problem. That discards the correlation and generation state used to reject stale processes.

## Claude is waiting for permission

Named workers using `manual`, `acceptEdits`, `auto`, or `plan` can relay native Claude permissions into OpenCode. Answer the OpenCode prompt, use `claude_permission`, or run:

```sh
openclaude allow <worker> <permission-id>
openclaude deny <worker> <permission-id>
```

Attach to tmux if a dialog is project trust or MCP consent rather than a tool permission. Bypass workers never produce permission requests. Switching to bypass merely to clear a prompt is unsafe; use a container or VM if unattended execution is required.

## A send or wait timed out

A named-worker timeout stops waiting; it does not cancel Claude. Keep the request id and continue with:

```sh
openclaude wait <worker> <request-id> --timeout 600
openclaude request <worker> <request-id> --json
```

Stop the worker only when you intend to terminate the active Claude process. Picker cancellation behaves differently: after a short recovery grace, OpenClaude replaces the picker worker to prevent subsequent transcript drift.

## Claude hit a session or usage limit

OpenClaude records the turn as a durable failure and releases the worker. In picker mode the provider returns a rate-limit error. Inspect `openclaude status`, the `claude_worker status` result, or the TUI widget for the five-hour and seven-day windows and their reset times.

Usage status comes from Claude's official status-line JSON and normally appears only after an API response. It may be unavailable for some account types, and Claude can report more than 100 percent after a limit has been crossed. OpenClaude does not scrape `/usage`, tmux output, OAuth tokens, or private Anthropic endpoints.

Wait for the reported reset or select an appropriate account-supported model. Repeated restarts do not reset subscription limits and can create additional sessions.

## Worktree startup failed

Run:

```sh
git status --short --branch
git worktree list
```

For `external`, confirm that the base ref exists, the requested path is not already occupied, and the repository permits another linked worktree. For `claude`, attach to see Claude's own worktree error. For `current`, confirm OpenCode passed the checkout you expected.

OpenClaude never removes a worktree or branch on stop. Review its status and preserve wanted changes before using `git worktree remove`. Use `git worktree prune` only after independently confirming that listed administrative paths are stale. Do not remove a worktree while either OpenCode or Claude is using it.

## The wrong named worker is selected

If `worker` is not configured, OpenClaude derives a stable id from the current directory path. Different linked-worktree paths therefore get different defaults. Pass an explicit worker to the tool or set the server `worker` option when deliberate reuse is required.

Workers are project-scoped. A worker name already owned by another project is unavailable instead of being listed, resumed, stopped, or replaced. Choose another name rather than moving runtime files between projects.

Picker workers are reserved to their OpenCode session, model, and `build` agent. Send picker turns through the selected `openclaude/<model>`, not `claude_send`. Use a non-OpenClaude model for `plan`, background, and custom agents.

## Status is stale or incomplete

Tool activity, cwd, worktree metadata, and usage limits arrive through Claude's status line and read-only hooks. They are observational, not request acknowledgments. A correlated final, question, or error reply is held in `finishing` until Claude's matching Stop hook confirms that the agent loop ended; only then is it a completion record.

The TUI selects the worker associated with the current directory and session, while account limits can come from the freshest status record. Confirm details with `openclaude status <worker> --json`. If Claude has not made an API request yet, limit fields can legitimately be absent.

Leave `OPENCLAUDE_LOG_TOOL_INPUTS` unset for normal use. If a maintainer asks for input-preview diagnostics, enable it only in a controlled environment, reproduce once, redact the output, and disable it again.

## Safe cleanup

Stop workers through the manager so it can fence late Channel writes and mark active requests consistently:

```sh
openclaude stop <worker>
```

Then inspect preserved Git worktrees and the private state root. Remove either only when no worker or OpenCode process uses it and all wanted changes and replies have been exported. Never expose the loopback ports or copy their bearer tokens into a bug report.

If a reproducible issue remains, follow the private process in `SECURITY.md` for security impact or open a normal issue only after the project repository and its issue tracker have been verified.
