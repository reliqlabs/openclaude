# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

A changelog entry describes a source milestone; it does not by itself assert that the version is available from npm. Verify registry provenance before installing a release.

## [Unreleased]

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
