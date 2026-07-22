# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

A changelog entry describes a source milestone; it does not by itself assert that the version is available from npm. Verify registry provenance before installing a release.

## [Unreleased]

### Added

- An Oh-My-Pi (omp) extension module (`dist/omp/extension.js`, package export `./omp`) with the four worker tools, a `/claude` status command, footer status and pending-permission widgets, and an opt-in in-process model provider exposing `openclaude/sonnet`, `openclaude/opus`, and `openclaude/fable` over the Channel bridge with progress replies streamed as thinking output.
- omp advisor support: an OpenClaude model pinned as the advisor drives a dedicated read-only Claude worker in `plan` mode, keyed to the advisor's stable session id. Exact omp `advise`/`read`/`grep`/`glob` grants map only to Claude `Read`/`Grep`/`Glob`, strict MCP configuration isolates the reply channel, and broader grants fail closed. The provider synthesizes an `advise(note, severity?)` call from Claude's reply (or ends silently). Intended for a cheap main model plus a Claude advisor.
- A frontend-neutral picker core (`src/picker/core.ts`) extracted from the OpenCode broker: admission serialization, transcript-cursor continuity, completion sharing, and owned-worker shutdown are now shared by both hosts.
- Environment-based omp configuration (`OPENCLAUDE_*` variables and the `--openclaude-picker` flag) validated at extension load. Picker mode is a single opt-in: `OPENCLAUDE_PICKER=1` or `--openclaude-picker` registers capture-only provider workers with Claude-native tools disabled, while named workers retain their independently configured permission mode.
- An omp host-tool bridge that sends Claude the exact per-turn catalog, JSON Schemas, and tool choice; authenticates a captured call against that contract; emits omp's normal tool-call stream; and resumes the same Claude worker with the host result. It supports automatic, `none`, `any`/`required`, and named choices, with one call per Claude turn and multiple calls through continuations.
- Essential registration for the four `claude_*` worker tools and forwarding of omp's trusted `xd://` `read`/`write` device guidance, allowing discoverable custom and MCP tools to stay behind omp's `write`-based invocation, approval, and execution boundary.
- Doctor support for omp: host harnesses are optional and reported individually, advertised OpenCode/omp version ranges are enforced, and a profile/XDG-aware advisory flags active Anthropic credentials stored by omp's built-in subscription login, which OpenClaude never uses.

### Fixed

- OpenCode and omp picker catalogs advertise the current Claude family aliases' 1M-token context windows instead of prematurely compacting at the former conservative 200K metadata limit.
- Provider-owned unattended workers explicitly accept Claude Code's workspace-trust dialog as well as the development-Channel warning, so a new checkout can come online without a terminal. Named-worker Channel consent remains a separate choice and never implicitly trusts the workspace.
- omp and OpenCode now gate effective configured development-Channel consent, not only a per-call override, before auto-starting a named worker.
- Rendered omp AGENTS/generic-rule/custom-system/WATCHDOG instructions and specialized-mode context are forwarded while stock host tool-loop boilerplate is replaced with the exact OpenClaude contract; unresolved `rule://` and `skill://` descriptions remain explicitly reference-only.
- omp picker models now expose thinking-effort levels. The model registers as reasoning-capable with `low`/`medium`/`high`/`xhigh`/`max`, and the selected effort is generation-fenced and confirmed on the live Claude Code worker before dispatch. omp's "minimal" maps to Claude's `low`.
- OMP ordinary turns use a manual, capture-only Claude worker with an explicitly empty native-tool set. No-tools and one-shot side turns use an isolated bounded lane with an empty host catalog, immediate text tool results resume the same worker in full, and historical results retain bounded previews plus identity digests.
- OMP owned text-tool dialects now fail with an actionable native-transport diagnostic instead of silently hiding the structured catalog from OpenClaude.

### Security

- Updated the locked `fast-uri` transitive dependency to 3.1.4, addressing the high-severity literal-backslash authority confusion advisory in the MCP SDK's Ajv dependency chain.
- omp permission handling fails closed: relayed native Claude permissions and risky worker launches are denied in non-interactive omp modes, and allowing a permission always requires an interactive confirmation.
- Picker/advisor workers validate their complete persisted launch policy before reuse. Ordinary omp lanes require an explicitly empty Claude-native tool list and expose only the reply and host-call capture channels; the advisor keeps its separate exact read-only tool list. Strict MCP configuration, empty user/project/local setting sources, and disabled auto memory apply throughout; managed Claude policy remains an administrator-controlled host boundary.
- Channel host-tool calls are request-correlated and accepted only when the tool name and choice match the exact catalog supplied for that turn; missing required calls and oversized arguments fail closed.
- Worker shutdown durably fences the exact generation, verifies tmux worker/home/generation ownership before killing, retries interrupted cleanup without adopting replacements, and retains ownership across bounded frontend cleanup failures.
- Channel hooks now require a live, fresh bridge lease and a nonterminal active request; malformed records, durable Stop events, transport loss, terminal replies, stale generations, and missing hook identity all fence native tools. Queued stdio notifications remain accepted exactly once instead of being misreported as failed, including permission decisions.
- Picker frontends exact-restart offline owned generations, serialize policy changes and crash-residue adoption, bind transcript identity to full tool arguments/results and unsupported historical blocks, and complete generation-fenced cleanup within omp's shutdown deadline.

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
