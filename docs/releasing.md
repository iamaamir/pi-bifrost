# Release a package

This runbook is for maintainers releasing `pi-bifrost` to npm. The release has
three stages: prepare a version, merge its pull request, and finalize from
`main`. A version pull request does not create a tag or publish a package.
Merging it and publishing the package require separate owner authorization.

## Before you start

1. Choose an unused stable version in `X.Y.Z` form. Each component must be a
   nonnegative safe integer without leading zeroes. The version must be greater
   than the current version. Prerelease versions are not supported.
2. Use Node.js 24 and install dependencies with `npm ci`. See
   [development requirements](../DEVELOPMENT.md#requirements).
3. Make sure that `origin` fetch and push both point to
   `iamaamir/pi-bifrost` on GitHub. Finalization rejects other repositories.
4. Make sure that you can push a tag. For publication, make sure that your npm
   account can publish `pi-bifrost` to `https://registry.npmjs.org/`.
5. Review the changelog, release scope, applicable open risks, and the evidence
   required by the [coverage contract](testing-coverage.md). Fake-provider
   checks do not prove live-provider behavior.

Do not disable required checks to make a release pass. The version-only policy
admits synchronized increases without a ruleset change. If a check rejects the
change, investigate the finding. A protected-policy migration is a separate
owner-controlled procedure described in [developer tooling](dev-tooling.md).

## Prepare the version pull request

1. Start a release branch from current `main` in a clean worktree.
2. Preview the version change. Replace `X.Y.Z` in every command in this runbook
   with the version selected for this release.

   ```bash
   npm run release -- --prepare --version X.Y.Z --dry-run
   ```

3. Prepare the version:

   ```bash
   npm run release -- --prepare --version X.Y.Z
   ```

The command updates the version in `package.json` and the two matching values
in `package-lock.json`. It does not update the changelog, commit, tag, push, or
publish. It rejects a dirty worktree, mismatched manifests, and a target that is
not greater than the current version. Do not run prepare again for a version
already on `main`.

4. Update `CHANGELOG.md` separately. Review the release heading, date, upgrade
   warnings, and package links.
5. Review the diff. Check that the manifest and lockfile changes contain only
   the synchronized version values. A dependency, setting, formatting, or mode
   change is not a version-only change.
6. Commit the changes and open a pull request. Follow the
   [coverage contract](testing-coverage.md#local-feedback-and-ci-qualification)
   for local checks, independent review, and revision-bound evidence.
7. Wait for the required `release-gates` and `complexity-trusted` checks on the
   current pull request and proposed merge. The owner merges the pull request
   through the supported rebase path after review and qualification.

## Finalize from main

1. Wait for applicable post-merge verification on the landed revision. Check
   that the result covers the revision and release scope. A pull request head
   result alone does not prove the landed tree was tested.
2. In a clean worktree, check out local `main` and update it to the exact live
   `origin/main` tip. Confirm the package and lockfile contain `X.Y.Z`.
3. Run the publication dry run:

   ```bash
   npm run release -- --finalize --version X.Y.Z --publish --dry-run
   ```

The dry run checks repository identity, local and remote `main`, manifest
versions, tag absence, and registry version absence. It does not pack or
validate a tarball, create a tag, push, or publish. Omitting `--publish` also
omits the registry version check.

4. After the owner authorizes the release, publish with:

   ```bash
   npm run release -- --finalize --version X.Y.Z --publish
   ```

This command packs and validates the artifact, creates an annotated `vX.Y.Z`
tag at the verified revision, pushes the tag, then publishes the artifact to
npm. It checks `main` again before effects, but those checks are not atomic
with the remote effects. Coordinate other changes to `main` during the release.

Do not omit `--publish` if npm publication is intended. Finalization without
it still pushes the tag. A later finalize refuses an existing tag. Ask the owner
for a reconciliation plan instead of retrying.

5. After success, check the remote tag target and npm version. Record the
   release revision, tag, registry version, and qualification evidence.

   ```bash
   git ls-remote --tags origin "refs/tags/vX.Y.Z" "refs/tags/vX.Y.Z^{}"
   npm view pi-bifrost@X.Y.Z version --registry https://registry.npmjs.org/
   ```

## If a step fails

Stop and read the complete error. Do not blindly rerun `--finalize`, delete a
tag, or publish an artifact. A timeout or interrupted command does not prove
that a process or remote effect stopped. Inspect the local tag, remote tag,
registry version, and any artifact path named in the error. Wait for any
remaining child processes to settle. Ask the owner to reconcile uncertain
state before another effect.

If preparation reports uncertain rollback or cleanup, preserve the reported
paths. Inspect both manifests and any recovery copies before editing or removing
them. Do not assume the two files have matching versions.

If the post-pack `main` check fails before tag creation, the command removes
its private artifact. An interrupted pack can leave its directory for inspection.
Failures after a tag effect can retain the artifact and report its path. A
successful tag-only finalization removes the artifact. Do not assume an
artifact exists unless the command reports it.
