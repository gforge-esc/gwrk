# Implementation Plan

Build the authenticated four-level Portfolio Portal User Interface (UI) on `gwrk.gforge.ai` using Feature `057` HTTP Application Programming Interfaces (APIs). Upgrade Slack commands and App Home to show open work with canonical OAuth-safe deep links. Keep every public view and `metadata-only` rule intact. Blocked: none.

> Feature: `058-portfolio-portal-ui-and-slack-deep-links`
> Spec: [spec.md](./spec.md)
> Data Model: [data-model.md](./data-model.md)
> Contracts: [deep-links-and-slack.md](./contracts/deep-links-and-slack.md), [portal-ui-router.md](./contracts/portal-ui-router.md)

## Architecture Overview

```mermaid
flowchart LR
  SlackCmd["src/server/slack-commands.ts"] --> DeepLinks["src/domain/deep-links.ts"]
  SlackCmd --> SlackFmt["src/domain/slack-status.ts"]
  SlackCmd --> SlackRbac["src/domain/slack-routing.ts"]
  SlackHome["src/server/slack-home.ts"] --> DeepLinks
  SlackApp["src/server/slack.ts"] --> SlackCmd
  SlackApp --> SlackHome
  DeepLinks -->|"/?project=slug&..."| Portal["scripts/build-portal.py -> portal-html.ts"]
  Portal -->|Unauthenticated| OAuth["sessionStorage + /oauth2/start"]
  OAuth -->|Google Session Cookie| Portal
  Portal --> Api["Feature 057 /api/* Routes"]
  Api --> L0["Level 0: Portfolio and Judgment"]
  Api --> L1["Level 1: Project Workspace"]
  Api --> L2["Level 2: Initiative Detail"]
  Api --> L3["Level 3: Gates, Commitments, and Run Logs"]
```

## Type Dependency Graph

```mermaid
graph TD
  DeepLinks["src/domain/deep-links.ts"] --> DomainBarrel["src/domain/index.ts"]
  DeepLinks --> SlackStatus["src/domain/slack-status.ts"]
  SlackStatus --> DomainBarrel
  SlackRouting["src/domain/slack-routing.ts"] --> DomainBarrel
  DeepLinks --> SlackCommands["src/server/slack-commands.ts"]
  SlackStatus --> SlackCommands
  SlackRouting --> SlackCommands
  PlanSync["src/server/plan-sync.ts"] --> SlackCommands
  DbRuns["src/db/runs.ts"] --> SlackCommands
  DeepLinks --> SlackHome["src/server/slack-home.ts"]
  PlanStore["src/engine/plan-store.ts"] --> SlackHome
  SlackCommands --> SlackApp["src/server/slack.ts"]
  SlackHome --> SlackApp
  BuildPortal["scripts/build-portal.py"] --> PortalHtml["src/server/routes/portal-html.ts"]
  BuildPortal --> LinkTest["tests/portal/test_link_integrity.py"]
  PortalHtml --> PortalTest["src/server/routes/portal-html.test.ts"]
```

## Observed Baseline

| Surface | Current Module | Observed Gap | Planned Change |
|---|---|---|---|
| Deep-link grammar | None | No canonical OAuth-safe `/` query-param URL builder | Add pure `src/domain/deep-links.ts` and barrel export |
| Slack plan RBAC | `src/domain/slack-routing.ts`, `src/domain/slack-status.ts` | Missing `"features"` subcommand schema and read rule | Add `"features"` to schema and `read` access list |
| Slack formatters | `src/domain/slack-status.ts` | No `plan features` or `status <feature>` formatter and no links | Add both formatters and open-first status links |
| Slack commands | `src/server/slack-commands.ts` | Lacks `plan features`, legacy `status <feature>`, raw `adr list`, unlinked `logs` | Wire `PlanStore`, summaries, run IDs, and deep links |
| Slack App Home | `src/server/slack-home.ts`, `src/server/slack.ts` | Slices `001..010` features, ignores `db` and `portalOrigin` | Order open work first, add 3-shipped fallback and portal button |
| Portal query router | `scripts/build-portal.py`, `src/server/routes/portal-html.ts` | Hash-only router with no OAuth target preservation | Add `/` query router, splash auto-dismiss, and `sessionStorage` restore |
| Authenticated UI | `scripts/build-portal.py` | Only exposes raw `/api/auth/session` and logout console | Render Level 0 through Level 3 views from Feature `057` APIs |
| Portal link contract | `scripts/build-portal.py`, `tests/portal/test_link_integrity.py` | Rejects `/?view=portfolio` root query links | Allow root query links while blocking unserved paths and `.html` |

## Decision Authority and Sister Spec Alignment

All Decided Architecture Decision Records (`ADR-001` through `ADR-012` and `ADR-014`) remain binding. `ADR-013` and `ADR-015` stay `Proposed` until human ratification (`AX-004`). No `Proposed` record conflicts with any `Decided` constraint in this feature.

| Sister Spec | Shared Surface | Compatibility |
|---|---|---|
| `018-build-plan-orchestrator` | `PlanStore`, `PlanSolver`, `DriftDetector` | Read-only project-scoped plan reads with zero CLI changes |
| `029-decision-records` | `.gwrk/decisions/index.md` table format | Parse Proposed and Decided rows inside verified checkouts |
| `048-project-identity-slack` | `EnrolledProject`, `notificationPolicy`, Slack RBAC | Preserve multi-project isolation and `metadata-only` redaction |
| `051-hosted-aws-pilot` | `scripts/build-portal.py`, `portal-html.ts`, `portal-html.test.ts` | Preserve public views, logout CSRF retry, and OpenAPI wire contracts |
| `056-server-build-plan-and-slack-status` | `src/domain/slack-status.ts`, `src/server/plan-sync.ts` | Keep legacy `blocks[0]` prefix and `< 3000` char block cap |
| `057-remote-phone-home-and-plan-api` | `/api/projects`, `/api/plan/*`, `/api/decisions`, `/api/runs` | Consume Feature `057` JSON schemas with zero edits to `auth-policy.ts` |

## Agent-Native CLI Compliance

Feature `058` introduces zero new `gwrk` CLI commands. Existing CLI commands preserve `withSignal` `[exit:N | Xs]` envelopes and `--format json` output under `ADR-004`. Build and verification scripts run non-interactively with deterministic exit codes.

| Script or Command | Type | Formats | Error Navigation |
|---|---|---|---|
| `pnpm build:portal` | `generator` | Deterministic stdout byte count | Fails exit `1` on secret tokens, `.html` hrefs, or invalid links |
| `pnpm test:portal-links` | `verifier` | Python unittest output | Fails exit `1` on broken guide or portal links |
| `node dist/cli.js define adr --check` | `verifier` | Text and `[exit:N \| Xs]` stderr | Emits actionable file and line findings on exit `1` |

## Contract Mapping

| Contract File | Symbols and Methods | Phase |
|---|---|---|
| `contracts/deep-links-and-slack.md` | `normalizePortalOrigin`, validators, and 7 deep-link URL builders | Phase 1 |
| `contracts/deep-links-and-slack.md` | `SlackPlanSubcommandSchema`, `requiredAccessForSlackCommand("plan", "features")` | Phase 1 |
| `contracts/deep-links-and-slack.md` | `formatSlackPlanFeaturesBlocks`, `formatSlackFeatureStatusBlocks`, `formatSlackStatusBlocks` | Phase 1 |
| `contracts/deep-links-and-slack.md` | `CommandContext.portalOrigin`, `handleSlashCommand`, `buildSlackLogResponse` | Phase 2 |
| `contracts/deep-links-and-slack.md` | `buildHomeTab`, `registerSlackHomeHandler`, `startSlackApp` | Phase 2 |
| `contracts/portal-ui-router.md` | `validate_portal_links`, query-param router, `gwrk_post_auth_query` OAuth restore | Phase 3 |
| `contracts/portal-ui-router.md` | Level 0 Portfolio and Level 1 Project Workspace views | Phase 3 |
| `contracts/portal-ui-router.md` | Level 2 and Level 3 Initiative Detail, Gates, Commitments, and Run Log Viewer | Phase 4 |

## Phases

### Phase 1: Pure Deep-Link Builder and Slack Formatters

#### Files

- `src/domain/deep-links.ts` (NEW: Add `normalizePortalOrigin` plus segment validators and pure query-param URL builders for FR-001)
- `src/domain/index.ts` (MODIFY: Re-export `src/domain/deep-links.ts` from the domain barrel for FR-001)
- `src/domain/slack-routing.ts` (MODIFY: Authorize `"features"` as `"read"` access in `requiredAccessForSlackCommand` for FR-002)
- `src/domain/slack-status.ts` (MODIFY: Extend `SlackPlanSubcommandSchema` plus add `plan features` and `feature status` and open-first status formatters for FR-002 and FR-003)
- `src/domain/deep-links.test.ts` (NEW: Add TR-001 tests for origin validation and canonical query URLs)
- `src/domain/slack-routing.plan.test.ts` (MODIFY: Add TR-002 tests for `"features"` read access and unknown subarg denial)
- `src/domain/slack-status.test.ts` (MODIFY: Add TR-003 tests for caps plus open-first fallback plus deep links and redaction)
- `src/architecture.test.ts` (MODIFY: Add TR-012 purity and barrel checks for `deep-links.ts` and Slack domain modules)

#### Governance & Skills Contract

| Field | Value |
|---|---|
| Architecture rules | `.gwrk/architecture.md`, `ADR-011`, `ADR-014`, Proposed `ADR-013` |
| Decisions | `ADR-005`, `ADR-011`, `ADR-014` |
| Skills | `compile-gate` |
| Delivers | `US-001`, `US-002`, `FR-001`, `FR-002`, `FR-003`, `FR-012` (domain purity) |

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-001 | unit | `src/domain/deep-links.test.ts` | Validates all canonical `/` query-param URLs, HTTPS and localhost origins, and unsafe input rejection |
| TR-002 | unit | `src/domain/slack-routing.plan.test.ts` | Asserts `"read"` access for `/gwrk plan features`, `"operate"` for `"sync"`, and `"maintain"` for unknown subargs |
| TR-003 | unit | `src/domain/slack-status.test.ts` | Asserts 10-row features cap, 6-phase cap, 5-open plus 3-shipped fallback, links, `< 3000` chars, and redaction |
| TR-012 | unit | `src/architecture.test.ts` | Enforces zero forbidden package or ambient clock imports and verifies domain barrel exports |

#### Done When

```bash
pnpm build
pnpm exec vitest run src/domain/deep-links.test.ts src/domain/slack-routing.plan.test.ts src/domain/slack-status.test.ts src/architecture.test.ts
```

### Phase 2: Slack Commands and Open-First App Home

#### Files

- `src/server/slack-commands.ts` (MODIFY: Wire `portalOrigin` plus `/gwrk plan features` plus plan-backed `status` plus `adr list` summaries and `logs` deep links for FR-004 through FR-006)
- `src/server/slack-home.ts` (MODIFY: Accept `db` and `portalOrigin` plus show open-first Initiatives with 3-shipped fallback and `Open Portal` button for FR-007)
- `src/server/slack.ts` (MODIFY: Resolve `portalOrigin` from config or env and forward `portalOrigin` and `db` to commands and App Home for FR-004 and FR-007)
- `src/server/slack-commands.plan-status.test.ts` (MODIFY: Add TR-004 through TR-006 integration tests for `plan features` and `status` and `adr list` and `logs`)
- `src/server/slack-commands.test.ts` (MODIFY: Add TR-005 and TR-006 checkout-confinement and symlink refusal and legacy fallback tests)
- `src/server/slack-home.test.ts` (MODIFY: Add TR-007 tests for open-first App Home ordering plus fallback plus redaction and portal button)
- `src/server/slack-integration.test.ts` (MODIFY: Verify `startSlackApp` forwards `portalOrigin` and `db` for FR-004 and FR-007)

#### Governance & Skills Contract

| Field | Value |
|---|---|
| Architecture rules | `.gwrk/architecture.md`, `.gwrk/ontology/domain.md`, `ADR-009`, `ADR-010`, `ADR-011`, `ADR-014` |
| Decisions | `ADR-001`, `ADR-002`, `ADR-003`, `ADR-005`, `ADR-009`, `ADR-010`, `ADR-011`, `ADR-014` |
| Skills | `compile-gate` |
| Delivers | `US-003`, `US-004`, `FR-004`, `FR-005`, `FR-006`, `FR-007`, `FR-012` (project isolation and privacy) |

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-004 | integration | `src/server/slack-commands.plan-status.test.ts` | Verifies `/gwrk plan features` open default, `all` stage, catalog link, `metadata-only` redaction, and `/gwrk help` |
| TR-005 | integration | `src/server/slack-commands.plan-status.test.ts` | Verifies plan-backed `/gwrk status <feature>` with phases, open PRs, runs, detail link, and bare status fallback |
| TR-005 | integration | `src/server/slack-commands.test.ts` | Verifies symlink escape refusal inside present checkouts and legacy dispatch fallback |
| TR-006 | integration | `src/server/slack-commands.plan-status.test.ts` | Verifies Proposed and Decided `/gwrk adr list` summary, `/gwrk logs` verdict, SQLite run ID resolution, and deep links |
| TR-006 | integration | `src/server/slack-commands.test.ts` | Preserves plain-text `.gwrk/decisions/index.md` checkout isolation and confined run log reads |
| TR-007 | integration | `src/server/slack-home.test.ts` | Verifies open-first App Home ordering, 3-shipped fallback, `metadata-only` counts-only mode, and `Open Portal` button |
| TR-007 | integration | `src/server/slack-integration.test.ts` | Verifies `startSlackApp` wires `portalOrigin` and `db` into slash commands and App Home |

#### Done When

```bash
pnpm build
pnpm exec vitest run src/server/slack-commands.plan-status.test.ts src/server/slack-commands.test.ts src/server/slack-home.test.ts src/server/slack-integration.test.ts
```

### Phase 3: Query Router and Level 0 and Level 1 UI

#### Files

- `scripts/build-portal.py` (MODIFY: Update `validate_portal_links` plus add query router plus Level 0 and Level 1 views for FR-008 and FR-009)
- `src/server/routes/portal-html.ts` (MODIFY: Regenerate deterministically via `pnpm build:portal` for FR-008 and FR-009 and FR-011)
- `tests/portal/test_link_integrity.py` (MODIFY: Add TR-011 tests for root query links while still rejecting bad paths and `.html` hrefs)
- `src/server/routes/portal-html.test.ts` (MODIFY: Add TR-008 query router and OAuth restore tests plus TR-009 Level 0 and Level 1 UI and XSS tests)

#### Governance & Skills Contract

| Field | Value |
|---|---|
| Architecture rules | `.gwrk/architecture.md`, `.gwrk/ontology/domain.md`, `ADR-009`, `ADR-010`, `ADR-014` |
| Decisions | `ADR-005`, `ADR-009`, `ADR-010`, `ADR-014` |
| Skills | `compile-gate` |
| Delivers | `US-005`, `US-006`, `FR-008`, `FR-009`, `FR-011` (generation and link integrity) |

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-008 | unit | `src/server/routes/portal-html.test.ts` | Verifies query-param routing, splash auto-dismiss, `sessionStorage` OAuth restoration, and all legacy public and logout tests |
| TR-009 | unit | `src/server/routes/portal-html.test.ts` | Verifies Level 0 Portfolio and all five Level 1 tabs from mocked Feature `057` JSON, `aria-current="page"`, `@container`, XSS escaping, and zero external CDN assets |
| TR-011 | unit | `tests/portal/test_link_integrity.py` | Verifies safe root query-param links pass while bad internal paths, relative `.html` hrefs, and missing anchors fail |

#### Done When

```bash
pnpm build:portal
pnpm test:portal-links
pnpm build
pnpm exec vitest run src/server/routes/portal-html.test.ts
```

### Phase 4: Level 2 and Level 3 Detail and Verification

#### Files

- `scripts/build-portal.py` (MODIFY: Add Level 2 and Level 3 Initiative Detail with `<details>` Phases plus Gates plus Commitments and log viewer for FR-010)
- `src/server/routes/portal-html.ts` (MODIFY: Regenerate deterministically via `pnpm build:portal` with full Level 0 through Level 3 UI for FR-010 and FR-011)
- `src/server/routes/portal-html.test.ts` (MODIFY: Add TR-010 tests for Level 2 and Level 3 `<details>` disclosures plus Gate badges plus log viewer and 404 fallback)

#### Governance & Skills Contract

| Field | Value |
|---|---|
| Architecture rules | `.gwrk/architecture.md`, `.gwrk/ontology/domain.md`, `ADR-001`, `ADR-002`, `ADR-003`, `ADR-011`, `ADR-014` |
| Decisions | `ADR-001`, `ADR-002`, `ADR-003`, `ADR-005`, `ADR-009`, `ADR-010`, `ADR-011`, `ADR-014` |
| Skills | `compile-gate` |
| Delivers | `US-007`, `US-008`, `FR-010`, `FR-011`, `FR-012` |

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-010 | unit | `src/server/routes/portal-html.test.ts` | Verifies Level 2 and Level 3 `<details>` disclosures, `1:1` Gate badges, Commitments, escaped redacted `logSnippet`, and `404` fallback |
| TR-011 | unit | `tests/portal/test_link_integrity.py` | Confirms regenerated portal passes link integrity checks with zero broken paths or secrets |
| TR-012 | integration | `src/architecture.test.ts` | Confirms `ADR-011` purity, full Vitest suite, `pnpm build`, `pnpm lint`, `pnpm build:portal`, and `node dist/cli.js define adr --check` |

#### Done When

```bash
pnpm build:portal
pnpm test:portal-links
pnpm exec vitest run src/domain/deep-links.test.ts src/domain/slack-status.test.ts src/domain/slack-routing.plan.test.ts src/server/slack-commands.plan-status.test.ts src/server/slack-commands.test.ts src/server/slack-home.test.ts src/server/slack-integration.test.ts src/server/routes/portal-html.test.ts src/architecture.test.ts
pnpm build
pnpm lint
node dist/cli.js define adr --check
```

## Coverage Matrix

Every User Story (`US-001` through `US-008`) and Functional Requirement (`FR-001` through `FR-012`) maps below. Every Technical Constraint (`TC-001` through `TC-009`) and Testing Requirement (`TR-001` through `TR-012`) maps below too. `spec.md` defines no `DM-###` or `SC-###` or `VR-###` IDs. Zero items remain unaccounted.

| Item | Summary | Phase | Verification |
|---|---|---|---|
| US-001 | Pure OAuth-safe deep-link builder | Phase 1 | TR-001, TR-012 |
| US-002 | Slack plan features and feature status formatters | Phase 1 | TR-002, TR-003, TR-012 |
| US-003 | Slack `/gwrk plan features` and plan-backed `/gwrk status <feature>` | Phase 2 | TR-004, TR-005 |
| US-004 | Deep-linked `/gwrk adr list` and `/gwrk logs` plus open-first App Home | Phase 2 | TR-006, TR-007 |
| US-005 | OAuth-safe query router and public portal preservation | Phase 3 | TR-008, TR-011 |
| US-006 | Level 0 Portfolio and Level 1 Project Workspace views | Phase 3 | TR-009, TR-011 |
| US-007 | Level 2 and Level 3 Initiative Detail and run log viewer | Phase 4 | TR-010, TR-011 |
| US-008 | Portal build and full verification | Phase 3, Phase 4 | TR-011, TR-012 |
| FR-001 | Pure deep-link builder in `src/domain/deep-links.ts` | Phase 1 | TR-001, TR-012 |
| FR-002 | Extend `SlackPlanSubcommandSchema` and Slack routing permissions | Phase 1 | TR-002, TR-012 |
| FR-003 | Pure Slack formatters for plan features and feature status | Phase 1 | TR-003, TR-012 |
| FR-004 | Wire `/gwrk plan features`, `portalOrigin`, and `/gwrk help` | Phase 2 | TR-004 |
| FR-005 | Upgrade `/gwrk status <feature>` to `PlanStore` and deep link | Phase 2 | TR-005 |
| FR-006 | Deep links and summaries for `/gwrk adr list` and `/gwrk logs` | Phase 2 | TR-006 |
| FR-007 | Open-first Slack App Home with portal link button | Phase 2 | TR-007 |
| FR-008 | Query router and OAuth target preservation | Phase 3 | TR-008, TR-011 |
| FR-009 | Authenticated Level 0 Portfolio and Level 1 Project Workspace UI | Phase 3 | TR-009, TR-011 |
| FR-010 | Level 2 and Level 3 Initiative Detail and run log viewer | Phase 4 | TR-010, TR-011 |
| FR-011 | Portal generation and regression verification | Phase 3, Phase 4 | TR-008, TR-009, TR-010, TR-011 |
| FR-012 | Hexagonal purity and non-goal enforcement | Phase 1, Phase 2, Phase 4 | TR-012 |
| TC-001 | Air-gapped default with zero external CDN assets and offline tests | Phase 1 through Phase 4 | TR-001 through TR-012 |
| TC-002 | Fail-fast config, invalid origin and bad query segment denial | Phase 1 through Phase 4 | TR-001, TR-002, TR-004, TR-008, TR-009 |
| TC-003 | Strict TypeScript ESM ES2022 with zero Biome lint errors | Phase 1 through Phase 4 | TR-012 |
| TC-004 | Hexagonal boundaries pass `src/architecture.test.ts` (`ADR-011`) | Phase 1, Phase 4 | TR-012 |
| TC-005 | OAuth-safe query links on `/` (`ADR-014`) | Phase 1, Phase 2, Phase 3, Phase 4 | TR-001, TR-004 through TR-010 |
| TC-006 | Privacy redaction (`metadata-only`) and `< 3000` char Slack blocks | Phase 1, Phase 2 | TR-003 through TR-007 |
| TC-007 | Accessibility (`aria-current`, `@container`, `<details>`) and XSS escaping | Phase 3, Phase 4 | TR-009, TR-010 |
| TC-008 | Backward compatibility for public portal, logout, link, and Slack tests | Phase 1 through Phase 4 | TR-003, TR-005, TR-006, TR-008, TR-011 |
| TC-009 | Zero edits to `auth-policy.ts`, `059` pipeline contracts, or `060` issues | Phase 1 through Phase 4 | TR-012 |
| TR-001 | `src/domain/deep-links.ts` origin and URL builder tests | Phase 1 | `src/domain/deep-links.test.ts` |
| TR-002 | `SlackPlanSubcommandSchema` and RBAC `"features"` tests | Phase 1 | `src/domain/slack-routing.plan.test.ts` |
| TR-003 | Pure Slack formatter caps, links, and canary redaction tests | Phase 1 | `src/domain/slack-status.test.ts` |
| TR-004 | `/gwrk plan features` and `/gwrk help` integration tests | Phase 2 | `src/server/slack-commands.plan-status.test.ts` |
| TR-005 | Plan-backed `/gwrk status <feature>`, symlink confinement, and fallback tests | Phase 2 | `src/server/slack-commands.plan-status.test.ts`, `src/server/slack-commands.test.ts` |
| TR-006 | `/gwrk adr list` summary, checkout isolation, and `/gwrk logs` deep-link tests | Phase 2 | `src/server/slack-commands.plan-status.test.ts`, `src/server/slack-commands.test.ts` |
| TR-007 | Open-first App Home, 3-shipped fallback, and portal button tests | Phase 2 | `src/server/slack-home.test.ts`, `src/server/slack-integration.test.ts` |
| TR-008 | Portal query router, splash auto-dismiss, OAuth restore, and legacy tests | Phase 3 | `src/server/routes/portal-html.test.ts` |
| TR-009 | Level 0 Portfolio and Level 1 Project Workspace rendering tests | Phase 3 | `src/server/routes/portal-html.test.ts` |
| TR-010 | Level 2 and Level 3 Initiative Detail, Gates, Commitments, and Run Logs tests | Phase 4 | `src/server/routes/portal-html.test.ts` |
| TR-011 | Portal link integrity unit tests | Phase 3, Phase 4 | `tests/portal/test_link_integrity.py` |
| TR-012 | Architecture boundary, build, lint, portal build, and ADR citation gates | Phase 1, Phase 4 | `src/architecture.test.ts` |

## Deferred Items

None. Full coverage of `specs/058-portfolio-portal-ui-and-slack-deep-links/spec.md`. Explicit non-goals remain deferred to Feature `059` (define and ship pipeline contracts) and Feature `060` (GitHub issue Discovery and `/gwrk issues`).
