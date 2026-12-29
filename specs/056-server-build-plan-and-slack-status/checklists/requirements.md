# Requirements Checklist: 056-server-build-plan-and-slack-status

Verify `specs/056-server-build-plan-and-slack-status/spec.md` has complete traceability, ontology alignment, and zero orphans before planning. Blocked: none.

> Created: 2026-12-29
> Feature: [spec.md](../spec.md)
> Authoritative ontology: [domain.md](../../../.gwrk/ontology/domain.md)

## User Stories

- [ ] US-001 Trunk push webhook auto-syncs server build plan (P0)
- [ ] US-002 Automatic build plan hydration on enroll, harvest, and lazy read (P0)
- [ ] US-003 Enriched HTTP status payload with plan and durable operations state (P0)
- [ ] US-004 Ontology-aligned Slack status without unbounded blocks (P0)
- [ ] US-005 Metadata-only privacy redaction across Slack status and plan (P0)
- [ ] US-006 Slack plan inspection commands for mobile operators (P0)
- [ ] US-007 Slack plan sync command, role permissions, and help text (P0)
- [ ] US-008 Hexagonal architecture, cross-project isolation, and quality gates (P0)

## Functional Requirements

- [ ] FR-001 HMAC-verified GitHub trunk `push` webhook fast-forwards checkout and syncs `PlanStore` (US-001)
- [ ] FR-002 `gwrk project enroll` hydrates `PlanStore` when `specs/` exists (US-002)
- [ ] FR-003 Durable harvest triggers post-sync `PlanStore` hydration via `HarvestExecutionPort` (US-002)
- [ ] FR-004 Lazy `PlanStore` hydration runs when empty on status and plan reads (US-002)
- [ ] FR-005 `GET /api/status` adds `plan` summary and durable harvest cursor metadata while preserving existing fields (US-003)
- [ ] FR-006 Bare `/gwrk status` resolves `verifiedCheckoutRoot` non-fatally (US-004)
- [ ] FR-007 Bare Slack `/gwrk status` renders four ontology-ordered sections with backward-compatible `blocks[0]` prefix and `< 3000` char cap (US-004)
- [ ] FR-008 `notificationPolicy: "metadata-only"` redacts identifying fields across `/gwrk status` and `/gwrk plan` (US-005)
- [ ] FR-009 Slack `/gwrk plan [status|next|waves|critical|verify]` renders mobile-bounded solver and drift output (US-006)
- [ ] FR-010 `requiredAccessForSlackCommand` registers `plan` read and `sync` operate permissions (US-007)
- [ ] FR-011 Slack `/gwrk plan sync` runs `PlanStore.initFromSpecs` and reports added, pruned, and reconciled counts (US-007)
- [ ] FR-012 `/gwrk help` documents `/gwrk plan` (US-007)
- [ ] FR-013 Hexagonal boundaries, shared server DB wiring, cross-project isolation, build, lint, and ADR checks pass (US-008)

## Testing Requirements

- [ ] TR-001 covers GitHub trunk push webhook sync, HMAC rejection, ignore reasons, and `issues` non-commitment boundary
- [ ] TR-002 covers `gwrk project enroll` automatic `PlanStore` hydration
- [ ] TR-003 covers durable harvest post-sync `PlanStore` update through `HarvestExecutionPort`
- [ ] TR-004 covers lazy `PlanStore` hydration on status and plan reads
- [ ] TR-005 covers enriched `GET /api/status` plan summary, operations state, and legacy field compatibility
- [ ] TR-006 covers non-fatal `verifiedCheckoutRoot` resolution on bare `/gwrk status`
- [ ] TR-007 covers four ontology-ordered Slack status sections, `blocks[0]` prefix, and `< 3000` char caps
- [ ] TR-008 covers `metadata-only` redaction across `/gwrk status` and `/gwrk plan`
- [ ] TR-009 covers `/gwrk plan` subcommands (`status`, `next`, `waves`, `critical`, `verify`, `sync`) and `/gwrk help`
- [ ] TR-010 covers `requiredAccessForSlackCommand` RBAC permissions for `plan`
- [ ] TR-011 covers multi-project DB isolation with overlapping feature slugs across all surfaces
- [ ] TR-012 covers `src/architecture.test.ts`, `pnpm build`, `pnpm lint`, and `gwrk define adr --check`

## Quality Gate

- [ ] Every user story has a `US-###` ID and maps to at least one FR (8 US, zero orphans)
- [ ] Every functional requirement has an `FR-###` ID and back-references at least one US (13 FR, zero orphans)
- [ ] Every FR maps to at least one TR in the coverage matrix (12 TR, zero orphans)
- [ ] Every acceptance scenario `then` clause has an executable shell assertion command
- [ ] Every FR with failure modes defines an Error States table
- [ ] Technical constraints include TC-001 (Air-Gapped), TC-002 (Fail-Fast), TC-003 (TypeScript Only), and feature-specific constraints
- [ ] Domain ontology classes, axioms (`AX-001` through `AX-006`), and Excluded Concepts (`Ticket`) appear faithfully
- [ ] Existing Decided ADRs (`ADR-001` through `ADR-012`, `ADR-014`) are preserved and Proposed ADRs (`ADR-013`, `ADR-015`) are not treated as ratified
- [ ] No plan, tasks, or production code files were modified
