# Requirements Checklist 058-portfolio-portal-ui-and-slack-deep-links

Verify `specs/058-portfolio-portal-ui-and-slack-deep-links/spec.md` has complete traceability and zero orphans before planning. Confirm ontology alignment and OAuth deep-link safety. Blocked: none.

> Created: 2026-12-29
> Feature: [spec.md](../spec.md)
> Authoritative ontology: [domain.md](../../../.gwrk/ontology/domain.md)

## User Stories

- [ ] US-001 Pure OAuth-safe deep-link builder (P0)
- [ ] US-002 Slack plan features and feature status formatters (P0)
- [ ] US-003 Slack `/gwrk plan features` and plan-backed `/gwrk status <feature>` (P0)
- [ ] US-004 Deep-linked `/gwrk adr list` and `/gwrk logs` plus open-first App Home (P0)
- [ ] US-005 OAuth-safe query router and public portal preservation (P0)
- [ ] US-006 Level 0 Portfolio and Level 1 Project Workspace views (P0)
- [ ] US-007 Level 2 and Level 3 Initiative detail and run log viewer (P0)
- [ ] US-008 Portal build and full verification (P0)

## Functional Requirements

- [ ] FR-001 Pure `src/domain/deep-links.ts` exported from `src/domain/index.ts` for canonical `/` query URLs (US-001)
- [ ] FR-002 Add `"features"` to `SlackPlanSubcommandSchema` and `"read"` access in `requiredAccessForSlackCommand` (US-002)
- [ ] FR-003 Pure Slack formatters for plan features and feature detail plus open-first status with redaction (US-002)
- [ ] FR-004 Wire `/gwrk plan features` using `PlanStore` with open default and catalog link plus help text (US-003)
- [ ] FR-005 Upgrade `/gwrk status <feature>` using `PlanStore` and open PRs plus runs and detail link (US-003)
- [ ] FR-006 Upgrade `/gwrk adr list` summary and `/gwrk logs <feature>` verdict with server deep links (US-004)
- [ ] FR-007 Open-first Slack App Home with recent-shipped fallback and portal link button (US-004)
- [ ] FR-008 Query-parameter router on `/` with splash auto-dismiss and OAuth `sessionStorage` restore (US-005)
- [ ] FR-009 Authenticated Level 0 Portfolio and Level 1 Project Workspace views using Feature `057` APIs (US-006)
- [ ] FR-010 Authenticated Level 2 and Level 3 Initiative Detail with `<details>` and `1:1` Gates plus Commitments (US-007)
- [ ] FR-011 Regenerate `portal-html.ts` via `pnpm build:portal` and pass portal tests and link checks (US-008)
- [ ] FR-012 Enforce `ADR-011` purity and project isolation plus non-goals and repo gates (US-008)

## Testing Requirements

- [ ] TR-001 covers `src/domain/deep-links.test.ts` canonical URLs and origin rejection
- [ ] TR-002 covers `src/domain/slack-routing.plan.test.ts` `"features"` read access
- [ ] TR-003 covers `src/domain/slack-status.test.ts` formatters and caps plus fallbacks and redaction
- [ ] TR-004 covers `/gwrk plan features` and `/gwrk help` in `slack-commands.plan-status.test.ts`
- [ ] TR-005 covers `/gwrk status <feature>` and bare `/gwrk status` in Slack command tests
- [ ] TR-006 covers `/gwrk adr list` and `/gwrk logs <feature>` deep links and redaction
- [ ] TR-007 covers App Home open-first ordering and recent-shipped fallback plus portal button
- [ ] TR-008 covers query router and splash auto-dismiss plus OAuth `sessionStorage` restore
- [ ] TR-009 covers Level 0 Portfolio and Level 1 Project Workspace views in `portal-html.test.ts`
- [ ] TR-010 covers Level 2 and Level 3 Initiative Detail and run log viewer in `portal-html.test.ts`
- [ ] TR-011 covers `pnpm test:portal-links` and `pnpm build:portal`
- [ ] TR-012 covers `src/architecture.test.ts` and `pnpm build` plus `pnpm lint` and ADR check

## Quality Gate

- [ ] Every user story has a `US-###` ID and maps to at least one FR (8 US, zero orphans)
- [ ] Every functional requirement has an `FR-###` ID and back-references at least one US (12 FR, zero orphans)
- [ ] Every FR maps to at least one TR in the coverage matrix (12 TR, zero orphans)
- [ ] Every acceptance scenario `then` clause has an executable shell assertion command
- [ ] Every FR with failure modes defines an Error States table
- [ ] Technical constraints include TC-001 and TC-002 plus TC-003 and feature-specific constraints
- [ ] Domain ontology classes and axioms (`AX-001` through `AX-006`) plus Excluded Concepts appear faithfully
- [ ] Decided ADRs (`ADR-001` through `ADR-012` plus `ADR-014`) stay preserved and Proposed ADRs stay unratified
- [ ] Explicit non-goals (`auth-policy.ts` plus `059` and `060`) are documented and untouched
- [ ] No plan or tasks or production code files were modified
