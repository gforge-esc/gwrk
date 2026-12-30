# Gap Matrix: 057 Remote Phone-Home and Plan API

Coverage matrix mapping Phases 1 through 5 requirements of `057-remote-phone-home-and-plan-api` to RED unit and integration test files.

| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |
|---|---|---|---|---|---|---|
| FR-001 | Extend HOSTED_ROUTE_TABLE with 10 routes and method-aware classifyHostedRoute with traversal rejection | unit | src/domain/auth-policy.plan-api.test.ts | yes | | phase-01 |
| FR-002 | Pure Zod request and response contracts for four-level HTTP APIs exported from domain barrel | unit | src/domain/plan-api.test.ts | yes | | phase-01 |
| FR-003 | Pure metadata-only notification sanitization helper stripping canary private errors, paths, branches, and repo slugs | unit | src/domain/slack-delivery.privacy.test.ts | yes | | phase-01 |
| FR-004 | GET /api/projects portfolio route with per-project RBAC, deterministic counts, 401 unauth, and clean degradation | integration | src/server/routes/projects.test.ts | yes | | phase-02 |
| FR-005 | /api/plan/* read and sync routes with filters, ontology-aligned detail, authored gates, solver waves, verify, and operator sync | integration | src/server/routes/plan.test.ts | yes | | phase-02 |
| FR-006 | Read-only GET /api/decisions route with status filtering, citation summary, RBAC, and clean empty degradation | integration | src/server/routes/decisions.test.ts | yes | | phase-02 |
| FR-007 | GET and POST /api/runs routes with operate RBAC, findOpenPr ingestion, bounded redacted logs, and cross-project 404 isolation | integration | src/server/routes/runs.test.ts | yes | | phase-03 |
| FR-008 | POST /api/notify metadata-only privacy enforcement before MessageBuilder and notifySlack | integration | src/server/routes/notify.privacy.test.ts | yes | | phase-03 |
| FR-008 | Hosted server route wiring in src/server/index.ts with browser CSRF and cross-project isolation | integration | src/server/auth-route-policy.plan-api.test.ts | yes | | phase-03 |
| FR-009 | Shared outbound HTTPS RemoteServerClient enforcing origin binding, redirect error, bounded timeout, and error redaction | unit | src/adapters/http/remote-client.test.ts | yes | | phase-04 |
| FR-010 | ShipBridge remote server phone-home routing runs to POST /api/runs and alerts to POST /api/notify with redacted warnings | unit | src/server/ship-bridge.remote.test.ts | yes | | phase-04 |
| FR-011 | CLI phone-home wiring for gwrk plan status, next, waves, critical, verify, and sync with local SQLite fallback | integration | src/commands/plan.remote.test.ts | yes | | phase-05 |
| FR-011 | CLI phone-home wiring for gwrk ship into ShipBridge and best-effort reportRun with local SQLite fallback | integration | src/commands/ship.remote.test.ts | yes | | phase-05 |
| FR-012 | Hexagonal purity for domain modules, inward-only remote-client adapter imports, and config schema extensions | unit | src/architecture.plan-api.test.ts | yes | | phase-01 |
| US-001 | Hosted route policy and pure domain contracts for four-level APIs | unit | src/domain/auth-policy.plan-api.test.ts | yes | | phase-01 |
| US-002 | Privacy enforcement for metadata-only notifications across pure helper and POST /api/notify | integration | src/server/routes/notify.privacy.test.ts | yes | | phase-03 |
| US-003 | Level 0 Portfolio overview endpoint with zero cross-project leaks | integration | src/server/routes/projects.test.ts | yes | | phase-02 |
| US-004 | Level 1 and Level 2 Build Plan read and sync endpoints | integration | src/server/routes/plan.test.ts | yes | | phase-02 |
| US-005 | Grounded Architecture Decisions endpoint | integration | src/server/routes/decisions.test.ts | yes | | phase-02 |
| US-006 | Level 3 Run listing, bounded log detail, and remote run ingestion | integration | src/server/routes/runs.test.ts | yes | | phase-03 |
| US-007 | Shared HTTPS RemoteServerClient and ShipBridge phone-home | unit | src/adapters/http/remote-client.test.ts | yes | | phase-04 |
| US-008 | CLI phone-home wiring, local fallback, and architecture gates | integration | src/commands/plan.remote.test.ts | yes | | phase-05 |
| TR-001 | HOSTED_ROUTE_TABLE and method-aware classifyHostedRoute tests | unit | src/domain/auth-policy.plan-api.test.ts | yes | | phase-01 |
| TR-002 | src/domain/plan-api.ts Zod schema validation and bounds tests | unit | src/domain/plan-api.test.ts | yes | | phase-01 |
| TR-003 | Pure metadata-only notification redaction canary tests | unit | src/domain/slack-delivery.privacy.test.ts | yes | | phase-01 |
| TR-004 | GET /api/projects portfolio RBAC and degradation tests | integration | src/server/routes/projects.test.ts | yes | | phase-02 |
| TR-005 | /api/plan/* features, detail, waves, critical, verify, and sync tests | integration | src/server/routes/plan.test.ts | yes | | phase-02 |
| TR-006 | GET /api/decisions filter, citation, RBAC, and read-only tests | integration | src/server/routes/decisions.test.ts | yes | | phase-02 |
| TR-007 | GET and POST /api/runs ingest, findOpenPr, bounded redacted log, and isolation tests | integration | src/server/routes/runs.test.ts | yes | | phase-03 |
| TR-008 | POST /api/notify metadata-only privacy blocking canary tests | integration | src/server/routes/notify.privacy.test.ts | yes | | phase-03 |
| TR-009 | RemoteServerClient HTTPS, origin binding, redirect, timeout, and redaction tests | unit | src/adapters/http/remote-client.test.ts | yes | | phase-04 |
| TR-010 | ShipBridge, gwrk plan, and gwrk ship remote phone-home and fallback tests | integration | src/server/ship-bridge.remote.test.ts | yes | | phase-04 |
| TR-011 | End-to-end hosted server wiring, CSRF, and cross-project overlap isolation tests | integration | src/server/auth-route-policy.plan-api.test.ts | yes | | phase-03 |
| TR-012 | Hexagonal purity, remote-client import boundaries, and config schema tests | unit | src/architecture.plan-api.test.ts | yes | | phase-05 |
| TC-001 | Offline deterministic local git, SQLite, and mocked fetch tests | integration | src/server/routes/projects.test.ts | yes | | phase-02 |
| TC-002 | Fail-closed auth, RBAC, origin, and malformed payload denials | integration | src/server/routes/runs.test.ts | yes | | phase-03 |
| TC-003 | Strict ESM TypeScript tests with zero any introductions | unit | src/domain/plan-api.test.ts | yes | | phase-01 |
| TC-004 | Hexagonal boundaries isolating pure domain modules and inward-only HTTP adapter | unit | src/architecture.plan-api.test.ts | yes | | phase-01 |
| TC-005 | Hosted route table, HEAD parity, and browser CSRF enforcement | integration | src/server/auth-route-policy.plan-api.test.ts | yes | | phase-03 |
| TC-006 | Outbound HTTPS origin binding, redirect error, timeout, and token redaction | unit | src/adapters/http/remote-client.test.ts | yes | | phase-04 |
| TC-007 | Strict per-project isolation and metadata-only privacy redaction | integration | src/server/routes/notify.privacy.test.ts | yes | | phase-03 |
| TC-008 | Non-goal boundary preserving portal 058, Slack 058, and issues 059 surfaces untouched | unit | src/architecture.plan-api.test.ts | yes | | phase-05 |
