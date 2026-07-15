# Contributing

OpenClaude is an independent integration around two fast-moving CLIs and Claude's research-preview Channel protocol. Small, testable changes with explicit compatibility assumptions are easiest to review.

## Development setup

Install Bun 1.2 or newer, then clone the repository and run:

```sh
bun install --frozen-lockfile
bun run release:check
```

`package.json` records the Bun version used for releases. Git and tmux are needed for worker integration behavior. Claude Code and OpenCode are needed only for opt-in live testing; the automated suite must not consume a Claude subscription allowance.

The primary checks are:

```sh
bun run quality
bun run check
bun test
bun run build
bun run package:check
```

`bun run release:check` runs all four. Run it before opening a pull request.

## Making a change

- Keep TypeScript strict and follow the existing module and error-handling style.
- Add or update tests for observable behavior. Prefer temporary runtime homes, fake Channel clients, and deterministic fixtures over live sessions.
- Update `README.md`, [configuration](./docs/configuration.md), or [troubleshooting](./docs/troubleshooting.md) when behavior visible to operators changes.
- Add a concise entry under **Unreleased** in `CHANGELOG.md` for user-visible changes.
- Treat worker state, request correlation, generation fencing, project ownership, and permission decisions as security-sensitive code.
- Preserve compatibility with the operating systems and OpenCode range declared in `package.json`, or update the documented support decision in the same pull request.
- Never commit runtime state, credentials, captured prompts, Claude transcripts, generated package tarballs, or a real `.opencode` user configuration.

Use `bun run format` to apply the repository's Biome formatting, lint, and import-order fixes. `bun run quality` is the non-mutating CI gate. Avoid unrelated mechanical changes in a focused pull request.

## Tests that use Claude Code

Live tests are manual and must be clearly identified in the pull request. Use a dedicated test repository and account context, inspect the tmux session, and stop the worker afterward.

Do not run bypass mode on the host merely to make a test unattended. If a live test requires bypass, run OpenCode, OpenClaude, Claude Code, and the test repository together inside the disposable container or VM boundary described in `SECURITY.md`.

Never include subscription usage, account identifiers, prompts, replies, or authentication output in test fixtures or issue reports.

## Pull requests

A pull request should explain the operator-visible outcome, the risk area, and how it was verified. Before requesting review, confirm that:

- `bun run release:check` passes from the intended commit;
- new failure paths have tests;
- package exports, executable modes, and packed contents still pass `package:check`;
- bundled third-party code is covered by `THIRD_PARTY_NOTICES.md`, and a clean packed consumer passes `bun audit --production`;
- documentation and the changelog match the implementation; and
- the diff contains no secrets or developer-specific absolute paths.

Architectural changes to the Channel protocol, provider facade, permission relay, runtime storage, or release process benefit from an issue or short design note before a large implementation.

Contributions are accepted under the repository's MIT license.
