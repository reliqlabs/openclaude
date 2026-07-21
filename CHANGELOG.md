# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

A changelog entry describes a source milestone; it does not by itself assert that the version is available from npm. Verify registry provenance before installing a release.

## [Unreleased]

### Added

- An Oh-My-Pi (omp) extension module (`dist/omp/extension.js`, package export `./omp`) with the four worker tools, a `/claude` status command, footer status and pending-permission widgets, and an opt-in in-process model provider exposing `openclaude/sonnet`, `openclaude/opus`, and `openclaude/fable` over the Channel bridge with progress replies streamed as thinking output.
- omp advisor support: an OpenClaude picker model pinned as the advisor (or a reviewer/watchdog role) drives a dedicated bypass Claude worker, keyed to the advisor's stable session id. The `streamSimple` handler detects an advisor turn by its `advise` tool, sends the review batch to Claude, and synthesizes an `advise(note, severity?)` tool call from the reply (or ends silently), short-circuiting the post-advice continuation without spending a Claude turn. Intended for a cheap main model plus a Claude advisor.
- A frontend-neutral picker core (`src/picker/core.ts`) extracted from the OpenCode broker: admission serialization, transcript-cursor continuity, completion sharing, and owned-worker shutdown are now shared by both hosts.
- Environment-based omp configuration (`OPENCLAUDE_*` variables and the `--openclaude-picker` flag) validated at extension load. Picker mode is a single opt-in: `OPENCLAUDE_PICKER=1` or `--openclaude-picker` registers the models, and the bypass permission mode and development-Channel consent picker workers require are implied for those workers only (never the worker tools), with a one-time session notice.
- Doctor support for omp: host harnesses are optional and reported individually, and an advisory flags Anthropic credentials stored by omp's built-in subscription login, which OpenClaude never uses.

### Fixed

- Unattended workers (picker workers, and named workers launched with `--accept-development-channel-risk`) now accept Claude Code's workspace-trust dialog for their working directory in addition to the development-channel warning. Previously a worker in a folder Claude had not trusted hung on the trust prompt and never came online. Auto-accepting trust is scoped to the same opt-in and grants nothing beyond the bypass those workers already run with.
- omp picker models now expose thinking-effort levels. The model registers as reasoning-capable with `low`/`medium`/`high`/`xhigh`/`max`, and the selected effort is applied to the live Claude Code worker with its `/effort` command (via `manager.setWorkerEffort`) before each turn. omp's "minimal" maps to Claude's `low`. Effort is Claude session state, so it is only re-sent when it changes.

### Security

- omp permission handling fails closed: relayed native Claude permissions and risky worker launches are denied in non-interactive omp modes, and allowing a permission always requires an interactive confirmation.

## [0.2.0] - 2026-07-15

### Added

- An authenticated loopback provider facade that exposes Claude Code sessions as `openclaude/sonnet`, `openclaude/opus`, and `openclaude/fable` models.
- Picker transcript compatibility, cancellation recovery, account-limit status, owned-worker shutdown, and rejection of unsafe background lanes.
- Project-scoped named-worker access across Git worktrees, strict plugin configuration, a structured environment doctor, stable CLI exit codes, and TypeScript declarations.
- Cross-platform CI, package smoke testing, dependency update automation, and a fail-closed npm release workflow.
- Publication, security, contribution, configuration, troubleshooting, and release documentation.
- A license-noticed bundled OpenTUI runtime slice that keeps build-only Babel tooling out of consumer installations.

### Security

- Closed worktree argument injection, terminal-reply overlap, stale hook/status writes, stale-generation client reads, and cross-project worker access.
- Added generation fencing to destructive and permission-sensitive operations and fail-closed recovery for a live tmux session whose Channel bridge is offline.
- Restricted picker mode to OpenCode's writable `build` agent, forwarded text system/developer instructions, and generation-fenced every picker request operation and shutdown admission.
- Held terminal replies in `finishing` until the correlated Claude Stop hook, preventing same-batch tool work from being reported complete early.
- Atomically fenced project-scoped starts, filtered TUI worker details by the same project identity, and required configured bypass launches to pass the dangerous-action prompt.
- Documented that permissions bypass is supported for untrusted inputs only inside a disposable container or VM, and that a worktree is not a security boundary.
- Required npm trusted publishing and provenance for the automated release path.

## [0.1.0] - 2026-07-13

### Added

- Persistent Claude Code Channel workers managed in tmux.
- Named-worker OpenCode tools, native Claude permission relay, direct CLI commands, and durable request correlation.
- Current-checkout, OpenClaude-managed external, and Claude-native worktree modes.
- Status-line ingestion for tool activity, worktree location, and Claude.ai usage windows.
