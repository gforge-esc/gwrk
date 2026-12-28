# Feature implementation report with GitHub deep links

Replace bare phase checklists in pull requests and Slack with one feature implementation report. Add canonical GitHub iOS deep links. Blocked: none.

## Context

[R014 research draft](../../docs/research/R014-absorb-and-cascade-harvest-slack/draft.md) established that reviewing individual phases adds zero value. The operator wants one decision-grade report at feature completion readable on iOS via Slack and the GitHub app.

This spec owns report assembly and PR body rendering. It also owns Slack review cards and canonical GitHub HTTPS deep links. Uninterrupted multi-phase shipping and harvest delivery separation belong to `055-uninterrupted-ship-harvest-delivery`.

## User stories

| ID | Situation | Motivation | Outcome |
|---|---|---|---|
| US-001 | A feature finishes shipping | Read findings, ADR status, commit count and time in the PR body | Decide merge or changes on iOS in under two minutes |
| US-002 | Slack posts a review notification | See the report summary and tap GitHub iOS deep links | Open PR files, spec or plan directly in the GitHub app |
| US-003 | Harvest or CLI inspects a shipped feature | Read the persisted structured report artifact | Preserve one decision record without reparsing raw logs |

## Functional requirements

- FR-001 (US-001, US-003). Build `FeatureImplementationReport` in pure domain policy at `src/domain/feature-report.ts`. Pass feature identity, carried phases and commit count as inputs. Pass run-manifest duration, review findings and ADR rows from `.gwrk/decisions/index.md`. Keep all filesystem, git and network effects in adapters under `ADR-011`.
- FR-002 (US-001 and US-002). Build canonical GitHub HTTPS deep links in `src/domain/github-links.ts`. Normalize SSH and HTTPS remotes into `https://github.com/<owner>/<repo>/...` URLs. Support PR overview and PR changed files links. Support spec blob and plan blob links. Never emit local filesystem paths in Slack cards or PR deep-link tables.
- FR-003 (US-001). Update `buildPrBody` in [ship-orchestrator.ts](../../src/engine/ship-orchestrator.ts#L2384-L2423) to render the report. Include five sections: Bottom line, Notable findings and Architectural decisions. Include Execution ledger and Deep links. Preserve the `<!-- gwrk:pr ... -->` metadata marker required by carry-forward and harvest parsers.
- FR-004 (US-002). Update `MessageBuilder.reviewReady` in [slack-messages.ts](../../src/server/slack-messages.ts#L102-L176). Show the verdict and commit count. Show approximate duration and ADR status. Include GitHub deep links to the PR, changed files and spec. Update `view_review` in [slack-actions.ts](../../src/server/slack-actions.ts#L887-L939) to post that summary in thread.
- FR-005 (US-003). Persist the structured JSON report under `specs/<feature>/.gwrk/runs/feature-report.json` during ship PR creation under `ADR-003`. Store schema version and generation timestamp with the report fields and deep links. Harvest (`055`) and CLI commands read this same artifact.
- FR-006 (US-001 through US-003). Report missing inputs without inventing values. Mark unavailable commit counts or durations as `not recorded`. Fail fast with a clear error when remote normalization cannot parse a configured repository.

## Report contract

| Section | Required contents |
|---|---|
| Bottom line | Feature ID, verdict, gate summary and PR deep link |
| Notable findings | Review findings, edge cases and trade-offs from run evidence |
| Architectural decisions | ADRs maintained and any ADR challenged against `.gwrk/decisions/index.md` |
| Execution ledger | Total commits, phases completed and approximate implementation time |
| Deep links | Canonical GitHub HTTPS URLs to PR overview, changed files, spec and plan |

## Error states

| Condition | Stderr or Slack output | Exit code |
|---|---|---|
| Unparseable GitHub remote URL | `Cannot build GitHub deep links: invalid repository remote` | `1` |
| Missing or corrupt run manifest during report build | Record `not recorded` for missing duration and log warning | `0` |
| Missing `feature-report.json` on `view_review` click | Fall back to PR metadata and post ephemeral notice in Slack | `0` |

## Acceptance assertions

- US-001: `pnpm test -- src/engine/ship-orchestrator.feature-report.test.ts` exits `0` and asserts all five report sections plus `<!-- gwrk:pr` marker in rendered PR markdown.
- US-002: `pnpm test -- src/server/slack-messages.test.ts src/server/slack-actions.test.ts` exits `0` and asserts `reviewReady` and `view_review` contain `https://github.com/` deep links and zero local filesystem paths.
- US-003: `pnpm test -- src/domain/feature-report.test.ts src/domain/github-links.test.ts` exits `0` and asserts deterministic JSON output matching the persisted report schema.

## Test requirements

- TR-001 (`src/domain/feature-report.test.ts`). Verify deterministic report assembly and ADR maintained or challenged grouping. Verify `not recorded` fallbacks and zero adapter imports.
- TR-002 (`src/domain/github-links.test.ts`). Verify SSH and HTTPS remote normalization and URL-encoded branch names. Reject non-GitHub or local paths.
- TR-003 (`src/engine/ship-orchestrator.feature-report.test.ts`). Verify `buildPrBody` renders all five sections and writes `feature-report.json`. Keep `<!-- gwrk:pr ... -->` intact across carried phases.
- TR-004 (`src/server/slack-messages.test.ts`, `src/server/slack-actions.test.ts`). Verify `reviewReady` and `view_review` include commit count and duration. Verify ADR status and GitHub iOS deep links appear with zero local paths.
- TR-005 (Gate). Verify `pnpm build && pnpm lint && pnpm test -- src/domain/feature-report.test.ts src/domain/github-links.test.ts src/engine/ship-orchestrator.feature-report.test.ts` exits `0`.

## References

- [ABSORB-AND-CASCADE.md](../../docs/product/ABSORB-AND-CASCADE.md)
- [R014 draft](../../docs/research/R014-absorb-and-cascade-harvest-slack/draft.md)
- [Architecture decision index](../../.gwrk/decisions/index.md)
