# Requirements Checklist: 057-remote-phone-home-and-plan-api

Verify `specs/057-remote-phone-home-and-plan-api/spec.md` has complete traceability, ontology alignment, hosted security coverage, and zero orphans before planning. Blocked: none.

> Created: 2026-12-29
> Feature: [spec.md](../spec.md)
> Authoritative ontology: [domain.md](../../../.gwrk/ontology/domain.md)

## User Stories

- [ ] US-001 Hosted route policy and domain contracts for four-level APIs (P0)
- [ ] US-002 Privacy enforcement for `metadata-only` notifications (P0)
- [ ] US-003 Level 0 portfolio overview endpoint `GET /api/projects` (P0)
- [ ] US-004 Level 1 and Level 2 build plan read and sync endpoints `/api/plan/*` (P0)
- [ ] US-005 Grounded architecture decisions endpoint `GET /api/decisions` (P0)
- [ ] US-006 Level 3 run listing, bounded log detail, and remote run ingestion `/api/runs` (P0)
- [ ] US-007 Shared HTTPS `RemoteServerClient` and `ShipBridge` phone-home (P0)
- [ ] US-008 CLI phone-home wiring, local fallback, and architecture gates (P0)

## Functional Requirements

- [ ] FR-001 Extend `HOSTED_ROUTE_TABLE` and method-aware `classifyHostedRoute` for all 10 routes with browser CSRF on `POST` and fail-closed `404`/`405` (US-001)
- [ ] FR-002 Add pure Zod request and response schemas in `src/domain/plan-api.ts` (US-001)
- [ ] FR-003 Add pure `metadata-only` notification policy redaction helper in `src/domain/slack-delivery.ts` without breaking existing `project-registry.ts` exports (US-002)
- [ ] FR-004 Implement `GET /api/projects` in `src/server/routes/projects.ts` with per-project RBAC and portfolio counts (US-003)
- [ ] FR-005 Implement `/api/plan/features`, `/api/plan/features/:featureId`, `/api/plan/waves`, `/api/plan/critical`, `/api/plan/verify`, and `POST /api/plan/sync` in `src/server/routes/plan.ts` (US-004)
- [ ] FR-006 Implement `GET /api/decisions` in `src/server/routes/decisions.ts` reading `.gwrk/decisions/index.md` and citation check summary (US-005)
- [ ] FR-007 Implement `GET /api/runs` and `POST /api/runs` in `src/server/routes/runs.ts` with bounded redacted log snippets and PR metadata ingestion (US-006)
- [ ] FR-008 Wire new routes in `src/server/index.ts` and enforce `metadata-only` policy on `POST /api/notify` before constructing Slack messages (US-002, US-003, US-004, US-005, US-006)
- [ ] FR-009 Implement shared `RemoteServerClient` in `src/adapters/http/remote-client.ts` enforcing `evaluateOutboundCredentialTarget`, `redirect: "error"`, bounded timeout, and `redactAuthText` (US-007)
- [ ] FR-010 Update `ShipBridge` in `src/server/ship-bridge.ts` to route remote run reporting and notifications through `RemoteServerClient` with best-effort error handling (US-007)
- [ ] FR-011 Wire `gwrk plan` (`status`, `next`, `waves`, `critical`, `verify`, `sync`) and `gwrk ship` to `RemoteServerClient` with clean local SQLite fallback (US-008)
- [ ] FR-012 Enforce `ADR-011` hexagonal purity, `ADR-014` route policy, non-goal boundaries (`058` and `059`), build, lint, and ADR checks (US-008)

## Testing Requirements

- [ ] TR-001 covers `HOSTED_ROUTE_TABLE` and method-aware `classifyHostedRoute` policy in `src/domain/auth-policy.test.ts`
- [ ] TR-002 covers `src/domain/plan-api.ts` Zod schemas in `src/domain/plan-api.test.ts`
- [ ] TR-003 covers `metadata-only` notification sanitization in `src/domain/slack-delivery.test.ts`
- [ ] TR-004 covers `GET /api/projects` RBAC and portfolio counts in `src/server/routes/projects.test.ts`
- [ ] TR-005 covers `/api/plan/*` read and sync endpoints in `src/server/routes/plan.test.ts`
- [ ] TR-006 covers `GET /api/decisions` filtering, RBAC, and read-only posture in `src/server/routes/decisions.test.ts`
- [ ] TR-007 covers `GET /api/runs` and `POST /api/runs` ingestion, log bounding, redaction, and cross-project `404` in `src/server/routes/runs.test.ts`
- [ ] TR-008 covers `POST /api/notify` `metadata-only` enforcement before Slack construction in `src/server/routes/notify.test.ts`
- [ ] TR-009 covers `RemoteServerClient` HTTPS, origin binding, `redirect: "error"`, timeout, and redaction in `src/adapters/http/remote-client.test.ts`
- [ ] TR-010 covers `ShipBridge`, `gwrk plan`, and `gwrk ship` remote phone-home and local fallback
- [ ] TR-011 covers hosted wiring, CSRF enforcement, and cross-project isolation in `src/server/auth-route-policy.test.ts`
- [ ] TR-012 covers `src/architecture.test.ts`, `pnpm build`, `pnpm lint`, and `node dist/cli.js define adr --check`

## Quality Gate

- [ ] Every user story has a `US-###` ID and maps to at least one FR (8 US, zero orphans)
- [ ] Every functional requirement has an `FR-###` ID and back-references at least one US (12 FR, zero orphans)
- [ ] Every FR maps to at least one TR in the coverage matrix (12 TR, zero orphans)
- [ ] Every acceptance scenario `then` clause has an executable shell assertion command
- [ ] Every FR with failure modes defines an Error States table
- [ ] Technical constraints include TC-001 (Air-Gapped), TC-002 (Fail-Fast), TC-003 (TypeScript Only), and feature-specific constraints
- [ ] Domain ontology classes, axioms (`AX-001` through `AX-006`), and Excluded Concepts (`Ticket`) appear faithfully
- [ ] Decided ADRs (`ADR-001` through `ADR-012`, `ADR-014`) are preserved and Proposed ADRs (`ADR-013`, `ADR-015`) are not treated as ratified
- [ ] Explicit non-goals (`058` portal UI and Slack formatting, `059` GitHub issues) are documented and untouched
- [ ] No plan, tasks, or production code files were modified
