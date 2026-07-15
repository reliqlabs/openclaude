# Releasing

The automated path publishes `@reliqlabs/openclaude` from a protected version tag through npm trusted publishing. Maintainers create signed tags as part of the release procedure. The workflow deliberately contains no npm token and fails before publication when the tag, package version, build, tests, audit, or package surface is wrong.

The identifiers below are intended project metadata, not a claim that either organization or package currently exists or is controlled by the maintainers. Complete and verify every prerequisite before enabling a release.

## One-time publication prerequisites

1. Create or take verified control of the public GitHub repository `reliqlabs/openclaude`. Add it as this Git checkout's remote and confirm that `package.json` repository, homepage, and bugs URLs exactly match it.
2. Create or take verified control of the npm organization scope `@reliqlabs` and the package `@reliqlabs/openclaude`. Confirm that the intended maintainers have publish rights and two-factor authentication.
3. If npm requires an initial package publication before its settings can be configured, perform only that bootstrap from a controlled maintainer machine with a short-lived granular token and required 2FA. Do not put the token in GitHub. Immediately revoke it after configuring trusted publishing. The normal and all subsequent releases must use the workflow.
4. Keep the GitHub repository public. npm provenance for public packages requires a public source repository, and the package repository URL must exactly identify the publishing repository.
5. In GitHub, create an environment named `npm`. Configure required reviewers and tag/branch deployment protection as appropriate for the owners.
6. In the npm package settings, add a GitHub Actions trusted publisher with the exact organization or user, repository `openclaude`, workflow filename `release.yml`, and GitHub environment `npm`. Permit npm publication. Each npm package can have only one trusted publisher.
7. Enable GitHub Private Vulnerability Reporting and publish a verified private security contact path.
8. Protect `main` and release tags, require the CI workflow, and limit who can create `v*` tags or approve the `npm` environment.

Trusted publishing requires a GitHub-hosted runner and `id-token: write`. Self-hosted runners are not supported for this workflow. After a successful trusted publication, revoke any remaining long-lived npm automation tokens. Do not create `NPM_TOKEN` repository or environment secrets.

Renaming `.github/workflows/release.yml`, moving the repository, changing owners, or changing the GitHub environment also requires updating the npm trusted-publisher configuration before the next release.

## Prepare a release

From a clean checkout of `main`:

1. Ensure CI is green and review Dependabot security updates.
2. Choose a stable Semantic Versioning version. The current workflow rejects prerelease suffixes.
3. Set the exact version in `package.json`, update the lockfile if it records metadata changes, and move the relevant `CHANGELOG.md` entries from **Unreleased** into a dated version section.
4. Run the same gate used by CI and release:

   ```sh
   bun install --frozen-lockfile
   bun run release:check
   bun audit --audit-level=high
   ```

5. Inspect the publication surface without executing package lifecycle scripts:

   ```sh
   npm pack --dry-run --json --ignore-scripts
   npm view @reliqlabs/openclaude versions --json
   ```

   CI also installs that tarball into a clean Bun consumer, imports every public entry point, exercises the CLI bins, and runs `bun audit --production`. Do not waive a red consumer audit merely because maintainer-only overrides make the repository audit green.

6. Commit the release metadata, have the commit reviewed, and ensure the remote CI result belongs to that exact commit.

The release job rebuilds from a frozen lockfile. Do not rely on locally generated `dist` files or an uncommitted dependency change.

## Tag and publish

Create a signed, annotated tag whose name exactly matches the package version:

```sh
git tag -s v0.2.0 -m "@reliqlabs/openclaude 0.2.0"
git push origin v0.2.0
```

Pushing `v*` starts `.github/workflows/release.yml`. The job:

- verifies a stable `vMAJOR.MINOR.PATCH` tag and exact `package.json` match;
- installs the pinned Bun and npm toolchain on a GitHub-hosted runner;
- performs a frozen install and `bun run release:check`;
- fails if the exact npm version already exists or if registry lookup fails unexpectedly;
- packs the already-checked tree with lifecycle scripts disabled; and
- publishes that exact tarball, again with lifecycle scripts disabled, using OIDC trusted publishing and npm provenance.

The workflow intentionally has only `contents: read` and `id-token: write`. It does not create a GitHub Release, mutate source, or use `NODE_AUTH_TOKEN`/`NPM_TOKEN`.

## Verify the release

After the workflow reports success:

```sh
npm view @reliqlabs/openclaude@0.2.0 name version dist.integrity repository --json
npm install --global @reliqlabs/openclaude@0.2.0
openclaude --version
```

Confirm in npm's package UI that the publication displays provenance linked to the expected public GitHub repository, workflow, commit, and tag. Test installation in a clean macOS or Linux environment rather than relying only on the maintainer checkout.

Only then announce the release or create a corresponding GitHub Release from the immutable tag.

## Failure and recovery

Check npm before rerunning a failed job. npm versions are immutable:

- If the version is absent, correct the source or trusted-publisher prerequisite, create a new reviewed commit, bump the version if the tagged commit changed, and push a new signed tag.
- If npm shows the version, treat it as published even if a later verification or announcement step failed. Never move or reuse the tag to publish different bytes.
- If a published package is broken, deprecate it with a clear replacement message, fix forward, and publish a higher patch version. Unpublish only when npm policy and a security incident genuinely require it.
- If publisher trust is suspected to be compromised, remove or replace the npm trusted publisher, revoke maintainer tokens and sessions, protect tags, and follow the private security process before releasing again.

Prereleases are intentionally not accepted by the current tag gate. Add a separately reviewed prerelease workflow and npm dist-tag policy before publishing one.

## Dependency and workflow maintenance

Dependabot tracks the Bun lockfile and GitHub Actions. Actions are pinned to full commit SHAs with their major tag recorded in comments; review the upstream release and permissions before merging an update.

When changing the Bun or npm version used in release automation, update the package-manager declaration or this document as appropriate and run the full release check. Changes to the release workflow deserve the same security review as changes to permission relay or bearer handling.
