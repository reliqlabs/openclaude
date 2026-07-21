# Security policy

OpenClaude controls a real Claude Code process, persists conversations locally, and can ask that process to execute tools. Treat it as developer infrastructure with the same authority as the operating-system account that launches it.

## Supported versions

Until the first verified npm release exists, the repository should be treated as prerelease software. After publication, security fixes are supported on the latest released minor line only. Older `0.x` versions may receive fixes when practical, but no backport is guaranteed.

An entry in `CHANGELOG.md` is not proof that a package was published. Verify the package version and provenance in the npm registry.

## Reporting a vulnerability

Do not disclose a suspected vulnerability in a public issue, discussion, prompt transcript, or tmux capture.

The maintainers must enable GitHub Private Vulnerability Reporting on the verified public repository before the first public release. Once enabled, use the repository's **Security** tab to submit a private report. If that channel is unavailable, use a private contact method that the verified repository owner has published; do not guess an address from package metadata.

A useful report includes:

- the OpenClaude, Claude Code, OpenCode, Bun, tmux, and operating-system versions;
- the launch mode (`current`, `external`, or `claude`) and permission mode;
- a minimal reproduction and the expected security boundary;
- whether another local process or user was involved; and
- redacted logs or state sufficient to reproduce the issue.

Remove prompts, replies, bearer tokens, credentials, filesystem paths that identify people, and tool inputs that contain secrets. Allow a reasonable period for triage and a coordinated fix before public disclosure.

## Bypass mode

`permissionMode: "bypass"` and `--bypass-permissions` launch Claude with `--dangerously-skip-permissions`. OpenCode picker mode always uses that behavior because an OpenCode model provider cannot relay interactive Claude permission prompts.

OpenCode picker mode supports only OpenCode's `build` agent. It rejects `plan`, background, and custom agent names because their tool restrictions cannot be enforced by a separate bypassed Claude Code process. A locally customized agent also cannot turn OpenCode picker mode into a sandbox; the bypass warning and process-isolation boundary remain authoritative.

The OpenCode plugin permission option is shared with named workers. When OpenCode picker mode forces a tuple to use bypass, any named worker auto-started from the same tuple inherits bypass unless its start explicitly selects a safer mode. Set `autoStart: false` when combining picker models with permissioned named workers.

The ordinary OMP picker has a different boundary: its Claude worker runs in `manual` mode with an explicitly empty native-tool set. Claude can only capture a tool request from the exact OMP catalog; OMP validates, approves, and executes that request. This avoids Claude permissions bypass, but it does not make OMP's tools or the operating-system account a sandbox. The separate OMP advisor path uses a fixed read-only Claude-native allowlist in `plan` mode.

For untrusted repositories, prompts, dependencies, or MCP servers, bypass mode requires process isolation in a disposable container or VM. A suitable boundary has:

- a dedicated, non-privileged user;
- no host SSH agent, cloud credentials, password stores, browser profiles, or unrelated source mounts;
- no Docker or container-runtime socket;
- only the project and deliberately selected credentials mounted;
- restricted outbound network access where practical; and
- a disposable filesystem or a reviewed path for exporting changes.

A Git worktree, tmux session, shell user prompt, or OpenCode permission setting is not a sandbox. Running bypass mode directly on a developer host is outside the supported security boundary, even when the repository is trusted.

## Trust model and sensitive data

- Claude's native tools and configured MCP servers inherit the authority and environment of the Claude Code process.
- Named workers can relay native Claude permission requests through OpenCode. An allow decision authorizes the described Claude action; it does not make the action sandboxed.
- The development Channel is a Claude research preview. Its consent flag acknowledges preview risk; it does not grant or revoke tool permissions.
- OpenClaude stores prompts, replies, worker metadata, hook events, and bearer material under `${XDG_STATE_HOME:-~/.local/state}/openclaude` or `OPENCLAUDE_HOME`. Private file modes reduce accidental access but do not defend against another process running as the same user.
- Worker and provider APIs bind to loopback and use random bearer tokens. Do not proxy, forward, or expose those ports.
- `OPENCLAUDE_LOG_TOOL_INPUTS=1` can record command strings and values despite bounded previews and key redaction. Leave it disabled except during controlled local diagnosis.
- Worktrees isolate Git checkouts, not credentials, processes, the network, or other files available to the user.
- OpenClaude does not need users to copy Claude OAuth material into OpenCode. Do not add code that reads, exports, or republishes Claude credentials.
- Each teammate must authenticate their own local Claude Code process with an eligible account or organization seat. Do not share accounts, runtime bearer files, or one user's loopback provider; OpenClaude is not a multi-user model gateway.

## Maintainer release security

The release workflow must use npm trusted publishing from a GitHub-hosted runner with OIDC provenance. Do not add an `NPM_TOKEN` or other long-lived npm credential to repository or environment secrets. See [docs/releasing.md](./docs/releasing.md) for the publication prerequisites and recovery procedure.
