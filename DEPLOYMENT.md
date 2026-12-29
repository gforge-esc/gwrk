# Deployment and release checklist

This checklist governs every `gwrk` release from `develop` to `main` and `gwrk.gforge.ai`. Blocked: none.

## Release flow

```mermaid
flowchart LR
  D[develop green] -->|squash feat or fix PR| M[main]
  M -->|release-please| R[Release PR]
  R -->|approve and merge| T[Tag and 5 assets]
  T -->|GwrkDeployRelease SSM| H[gwrk.gforge.ai]
  H -->|deploy succeeds| L[GitHub Latest]
  M -->|back-merge PR| D
```

## Pre-release checklist

Complete these checks on `develop` before opening the promotion pull request (PR) to `main`.

1. Merge all feature code and operator docs for this release into `develop`. Include updates in `deploy/linux-runner/README.md` and `deploy/blue-green/BOOTSTRAP.md` and `docs/site/`.
2. If `docs/site/*.md` changed, rebuild `src/server/routes/portal-html.ts` with Sphinx and commit it.

```sh
sphinx-build -b html docs/site docs/site/_build/html
python scripts/build-portal.py
pnpm exec biome format --write src/server/routes/portal-html.ts
```

3. If `docs/site/*.md` changed, run `python tests/portal/test_link_integrity.py` and `pnpm vitest run src/server/auth-session.test.ts`. Avoid standalone uppercase `TOKEN` in `docs/site/*.md` because `auth-session.test.ts` checks `\bTOKEN\b`.
4. Run `pnpm build` and `pnpm lint`. Also run `node dist/cli.js define adr --check`.
5. Run `pnpm vitest run tests/linux-runner/bundle-and-live-record.test.ts` when runner docs or scripts change.
6. Confirm EC2 instance ID `i-0dd947edd9281683f` matches in `scripts/release/deploy-client.py` and `deploy/blue-green/aws/bootstrap.json`. Confirm AWS IAM policy `FixedReleaseHandoff` targets that same instance.
7. Confirm executable `/usr/local/libexec/gwrk-deploy` is installed on `i-0dd947edd9281683f`. Confirm `gwrk:gwrk` owns `/run/gwrk` with mode `0750` via `RuntimeDirectory=gwrk gwrk/@SLOT@` or `/etc/tmpfiles.d/gwrk.conf`.
8. Confirm required secret files and migrations are documented and provisioned before service restart. Keep `/etc/gwrk/secrets/github-orgs/<org>` populated with mode `0640` and owner `root:gwrk` before enabling per-org mode.

## Cutting a release

1. Open a PR from `develop` to `main`.
2. Wait for both `ci (20)` and `ci (22)` checks to pass.
3. Squash-merge into `main` with a Conventional Commits subject. Use `fix:` for patch or docs releases and `feat:` for feature releases. Never use `chore:` or `release:`. Do not delete `develop`.
4. Watch `.github/workflows/release.yml` on `main` until `release-please` opens `chore(main): release cli <version>`.
5. If the release PR CI stops with `action_required`, approve it in GitHub Actions or via `gh api -X POST repos/gforge-esc/gwrk/actions/runs/<run-id>/approve`.
6. Wait for both `ci (20)` and `ci (22)` to pass on the release PR.
7. Merge the release PR with `gh pr merge <num> --merge --delete-branch`.

## Post-merge verification

| Step | Target | Check |
|---|---|---|
| Asset upload | 5 of 5 assets | `gh release view <tag>` lists all five release files |
| Automated SSM deploy | `ok: true` and `state: complete` | `deploy` job succeeds via `GwrkDeployRelease` v1 on `i-0dd947edd9281683f` |
| GitHub Latest marker | Promoted | `publish-latest` job sets `<tag>` as `Latest` for `gwrk update` |
| Live portal | Matches `<tag>` | Verify `https://gwrk.gforge.ai/` serves the updated release version |

If `deploy` fails with `INVALID_HOST_RECEIPT`, download the `production-deployment-<run>-<attempt>` artifact from the workflow run. Record its `commandId` and inspect the SSM invocation on `i-0dd947edd9281683f`.

## Post-release back-merge

1. Open a PR from `main` to `develop` titled `chore: back-merge main (<tag>) into develop`.
2. Watch the `pull_request` CI workflow run with `gh run watch <ci-run-id> --exit-status`.
3. Once both `ci (20)` and `ci (22)` pass, merge with `gh pr merge <num> --merge`. Do not delete `main`.
4. Fast-forward your local `develop` checkout with `git checkout develop && git pull --ff-only origin develop`.
