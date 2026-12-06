# Releasing @gman-ai/recorder

Releases are published from github.com/getmyagentnow/recorder by `.github/workflows/publish-recorder.yml`, never by
`npm publish` from a laptop. The workflow runs the release check, the test suites, the pack check and a dry run, then
publishes the exact tarball it checked and confirms npm serves the same bytes. Each release carries an npm provenance
statement that ties the tarball to the workflow run and commit that built it.

## Every release

1. On `main`, the version in `packages/gman-recorder/package.json` and `package-lock.json` is the one being released,
   `CHANGELOG.md` has a dated `## [x.y.z] - YYYY-MM-DD` section for it, and CI is green.
2. Dry run: Actions → Publish recorder → Run workflow from `main`, with the version and "publish" unticked.
3. Tag the release commit and push the tag:
   ```bash
   git tag recorder-vX.Y.Z && git push origin recorder-vX.Y.Z
   ```
4. Run the workflow again from the tag `recorder-vX.Y.Z` with "publish" ticked, and approve the `npm-publish`
   environment when asked.

The workflow stops before building anything if the run isn't on a tag, the tagged commit isn't on `main`, the changelog
section is undated, or npm already has that version.

## Checking a release

```bash
npm view @gman-ai/recorder@X.Y.Z dist.integrity     # matches the integrity the workflow printed
npm audit signatures                                 # in a project that installed it: verifies the provenance
```

The package page on npmjs.com links each version to the workflow run that published it.

## One-time setup

1. **Environment.** Settings → Environments → `npm-publish`: add the maintainers as required reviewers and limit
   deployments to tags matching `recorder-v*`.
2. **First publish (bootstrap).** npm can only attach a trusted publisher to a package that exists, so the first
   release uses a token:
   - On npmjs.com create a granular access token: read and write, only the `@gman-ai` scope, expiring in 7 days.
   - Save it as the `NPM_BOOTSTRAP_TOKEN` secret on the `npm-publish` environment (not a repository secret).
   - Run the release steps above.
3. **Trusted publishing.** On npmjs.com → `@gman-ai/recorder` → Settings → Trusted publisher → GitHub Actions:
   organization `getmyagentnow`, repository `recorder`, workflow `publish-recorder.yml`, environment `npm-publish`.
   The configuration has to complete a publish within 2 days or it expires.
4. **Lock it down.** Delete the `NPM_BOOTSTRAP_TOKEN` secret and revoke the token on npmjs.com. Then Settings →
   Publishing access → "Require two-factor authentication and disallow tokens". From then on the workflow is the only
   way to publish.
