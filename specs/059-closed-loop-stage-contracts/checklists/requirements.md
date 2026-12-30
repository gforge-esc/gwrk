# Requirements Checklist 059-closed-loop-stage-contracts

Verify `specs/059-closed-loop-stage-contracts/spec.md` has complete traceability, executable shell assertions, and zero orphans before planning. Confirm alignment with domain ontology and Decided Architecture Decision Records (ADRs). Blocked: none.

> Created: 2026-12-30
> Feature: [spec.md](../spec.md)
> Closes: GitHub issue `#335`
> Authoritative ontology: [domain.md](../../../.gwrk/ontology/domain.md)

## User Stories

- [ ] US-001 Direct JSON return in `extractJsonFromOutput` (P0)
- [ ] US-002 Polyglot test file validation in `validateTestGenerationIntents` (P0)
- [ ] US-003 Producer exit gate for `define tests` (P0)
- [ ] US-004 Unified `gap-matrix.md` gate resolution and `testTargets` sync (P0)
- [ ] US-005 Explicit gate generation counts and unmapped behavioral row failure (P0)
- [ ] US-006 Single pre-CI push boundary in `PR_CI` (P0)
- [ ] US-007 Detached worktree execution and target-branch spec lookup (P0)
- [ ] US-008 Offline pipeline handoff contract test and full verification (P0)

## Functional Requirements

- [ ] FR-001 Direct Step 0b return in `extractJsonFromOutput` for non-`"result"` JSON objects (US-001)
- [ ] FR-002 Polyglot test file acceptance via `isPolyglotTestFile` without redundant suffix rejection (US-002)
- [ ] FR-003 `gwrk-define-tests/PROMPT.md` requirements for `@phase N`, skip wrappers, dynamic imports, and `gap-matrix.md` phases (US-003)
- [ ] FR-004 Producer exit gate rejecting missing `@phase N` tags, missing skip wrappers, and static future-phase imports (US-003)
- [ ] FR-005 Profile-driven `getFormatCommand` formatting and lint verification in `stageDefineTests` (US-003)
- [ ] FR-006 Phase and requirement-ID (`FR-###`, `TR-###`, `US-###`, `TC-###`) gate resolution in `gate-gen.ts` (US-004)
- [ ] FR-007 Direct `tasks.json` phase `testTargets` sync from `gap-matrix.md` in `stagePlanToTasks` (US-004)
- [ ] FR-008 Separate `generated`, `inline`, `preserved`, and `unmapped` counts plus exit-1 failure on unmapped behavioral rows (US-005)
- [ ] FR-009 Single pre-CI manifest commit and push inside `PR_CI` and removal of post-CI evidence commit (US-006)
- [ ] FR-010 Post-CI final status telemetry recorded in SQLite and `POST /api/runs` via `RemoteServerClient` (US-006)
- [ ] FR-011 Detached worktree creation via `git worktree add --detach` for main-checkout branch while preserving Issue `#180` guard (US-007)
- [ ] FR-012 Target-branch `specs/<feature>/` ref lookup and detached `HEAD:refs/heads/<branch>` push with safe local ref update (US-007)
- [ ] FR-013 Offline end-to-end contract test in `src/engine/pipeline-handoff.test.ts` (US-008)
- [ ] FR-014 `ADR-011` architecture purity, `ADR-004` CLI compliance, non-goals, and repository verification gates (US-008)

## Testing Requirements

- [ ] TR-001 covers `extractJsonFromOutput` direct JSON return with embedded fences and unbalanced braces
- [ ] TR-002 covers `validateTestGenerationIntents` polyglot acceptance for `tests/portal/test_link_integrity.py`
- [ ] TR-003 covers `gwrk-define-tests/PROMPT.md` contract assertions
- [ ] TR-004 covers missing `@phase N` tag, skip wrapper, and static future-phase import rejections
- [ ] TR-005 covers `getFormatCommand` and `stageDefineTests` formatter plus lint exit gate
- [ ] TR-006 covers `parseGapMatrix` `Phase` parsing and requirement-ID gate resolution
- [ ] TR-007 covers `stagePlanToTasks` `testTargets` sync from `gap-matrix.md`
- [ ] TR-008 covers separate `generated`, `inline`, `preserved`, and `unmapped` counts and unmapped failure
- [ ] TR-009 covers single pre-CI manifest commit, push, SQLite telemetry, and `POST /api/runs`
- [ ] TR-010 covers detached worktree creation, target-ref spec lookup, and `HEAD:refs/heads/<branch>` push
- [ ] TR-011 covers `src/engine/pipeline-handoff.test.ts` offline handoff contract test
- [ ] TR-012 covers `src/architecture.test.ts`, `pnpm build`, `pnpm lint`, and `gwrk define adr --check`

## Quality Gate

- [ ] Every user story has a `US-###` ID and maps to at least one FR (8 US, zero orphans)
- [ ] Every functional requirement has an `FR-###` ID and back-references at least one US (14 FR, zero orphans)
- [ ] Every FR maps to at least one TR in the coverage matrix (12 TR, zero orphans)
- [ ] Every acceptance scenario `then` clause has an executable shell assertion command
- [ ] Every FR with failure modes defines an Error States table
- [ ] Technical constraints include TC-001, TC-002, TC-003, and feature-specific constraints
- [ ] Domain ontology classes, axioms (`AX-001` through `AX-006`), and Excluded Concepts appear faithfully
- [ ] Decided ADRs (`ADR-001` through `ADR-012` plus `ADR-014`) stay preserved and Proposed ADRs stay unratified
- [ ] Explicit non-goals (Feature `058` portal UI and Slack formatting, Feature `060` GitHub issues) are documented
- [ ] No plan, tasks, or production code files were modified
