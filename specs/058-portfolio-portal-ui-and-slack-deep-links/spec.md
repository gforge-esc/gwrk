# Feature 058 Portfolio Portal UI and Slack Deep Links

Build the authenticated four-level Portfolio Portal User Interface (UI) on `gwrk.gforge.ai` using Feature `057` HTTP Application Programming Interfaces (APIs). Upgrade Slack commands and App Home to show only open work with canonical OAuth-safe deep links. Keep every public portal view and `metadata-only` privacy rule intact. Blocked: none.

> Feature: `058-portfolio-portal-ui-and-slack-deep-links`
> Created: 2026-12-29
> Status: Draft
> Authoritative ontology: [domain.md](../../.gwrk/ontology/domain.md)
> Architecture decisions: [index.md](../../.gwrk/decisions/index.md)
> Reference mockup: `gwrk-portfolio-ui-mockup.html`

## 1. Overview

Feature `057` shipped authenticated HTTP APIs for projects and build plans. It also shipped endpoints for decisions and runs. Two operator gaps remain.

1. The portal at `gwrk.gforge.ai` serves public docs and a raw `/api/auth/session` panel. It has no authenticated UI for cross-project judgment or initiative inspection.
2. Slack surfaces hide or truncate active work. The `/gwrk plan` command lacks a `features` catalog view. The `/gwrk status <feature>` command reads legacy dispatch state instead of `PlanStore` and open Pull Requests (PRs). The `/gwrk adr list` command cuts `.gwrk/decisions/index.md` at 2,900 characters. The `/gwrk logs <feature>` command omits a server link. App Home slices `001` through `010` instead of open work.

```mermaid
flowchart LR
  Slack["Slack Commands and App Home"] --> Links["src/domain/deep-links.ts"]
  Slack --> Format["src/domain/slack-status.ts"]
  Links -->|"/?project=slug&..."| Portal["Portal / Query Router"]
  Portal -->|Unauthenticated| OAuth["sessionStorage + /oauth2/start"]
  OAuth -->|Google Session Cookie| Portal
  Portal --> API["Feature 057 /api/* Endpoints"]
  API --> L0["Level 0: Portfolio and Judgment"]
  API --> L1["Level 1: Project Workspace"]
  API --> L2["Level 2: Initiative Detail"]
  API --> L3["Level 3: Phases, Tasks, Gates, and Run Logs"]
```

### Domain Ontology Alignment

Every portal level and Slack block follows `.gwrk/ontology/domain.md`.

| Ontology Class | Role in Feature 058 | Boundary Rule |
|---|---|---|
| Initiative | Feature slug `NNN-kebab-slug` in Slack and Level 1 catalog | Decomposes into Phases and requires `spec.md` (`AX-005`) |
| Phase | Ordered execution node `phase-NN` in detail and wave views | Belongs to one Initiative and holds Tasks |
| Task | Atomic work item `T###` inside Level 2 Phase disclosures | Maps `1:1` to an executable Gate (`AX-001`) |
| Gate | Executable script with `# AUTHORED` badge and latest exit code | Non-zero exit blocks completion (`AX-002`, `AX-006`) |
| Commitment | Tracked repository artifact listed on Level 2 Initiative Detail | Must exist inside the verified checkout (`AX-003`) |
| Judgment | Human decisions in Level 0 queue and Decisions views | UI never ratifies ADRs or merges branches (`AX-004`) |
| Signal | Computable counts, drift status, citations, and run logs | Derived from Feature `057` APIs and ledger |
| Agent | Ephemeral executor backend on active counts and run rows | Replaceable worker and never a Judgment owner (`AX-004`) |
| Contract | Deep-link grammar and Slack formatter types in `src/domain/` | Pure boundary with zero I/O imports |
| Methodology | Repeatable intellectual workflow such as ontology construction | Distinct from portal views and Slack commands |

Excluded Concepts from `.gwrk/ontology/domain.md` stay excluded. External issue items (`Ticket`) stay deferred to Feature `060`. `Sprint` and `SandboxWorktree` remain excluded. `PromptTemplate` and `PullRequest` remain outside core domain classes. Open PR rows appear only as Judgment and Signal summaries.

### Architecture Decisions and Target Alignment

This specification preserves every Decided Architecture Decision Record (ADR) in `.gwrk/decisions/index.md`. Those records span `ADR-001` through `ADR-012` plus `ADR-014`. `ADR-013` and `ADR-015` remain `Proposed` until human ratification (`AX-004`).

| Decision | Status | Constraint Applied Here |
|---|---|---|
| `ADR-001` to `ADR-003` | Decided | Level 2 and Level 3 read Commitments and runs via Feature `057` APIs |
| `ADR-009` and `ADR-010` | Decided | Decisions views and `/gwrk adr list` read `.gwrk/decisions/index.md` directly |
| `ADR-011` | Decided | `src/domain/deep-links.ts` and Slack domain modules stay free of adapter imports |
| `ADR-013` | Proposed | Target purity aligns with `ADR-011` without treating `ADR-013` as ratified |
| `ADR-014` | Decided | Portal fetches `/api/*` via Google session cookie and uses query params on `/` |

### Cross-Spec Dependencies

| Spec | Shared Surface | Compatibility Requirement |
|---|---|---|
| `018-build-plan-orchestrator` | `PlanStore`, `PlanSolver`, `DriftDetector` | Read project-scoped plan data without changing local CLI contracts |
| `029-decision-records` | `.gwrk/decisions/index.md` table format | Parse Proposed and Decided rows while preserving checkout confinement |
| `048-project-identity-slack` | `EnrolledProject`, `notificationPolicy`, Slack RBAC | Preserve multi-project isolation and `metadata-only` redaction |
| `051-hosted-aws-pilot` | `scripts/build-portal.py`, `portal-html.ts`, `portal-html.test.ts` | Keep public views, logout CSRF retry, and OpenAPI wire contracts intact |
| `056-server-build-plan-and-slack-status` | `src/domain/slack-status.ts`, `src/server/plan-sync.ts` | Keep legacy `blocks[0]` prefix and `< 3000` char block cap |
| `057-remote-phone-home-and-plan-api` | `/api/projects`, `/api/plan/*`, `/api/decisions`, `/api/runs` | Consume exact Feature `057` schemas without editing `auth-policy.ts` |

### Explicit Non-Goals

1. Do not change `src/domain/auth-policy.ts` routes. Feature `057` already shipped every required hosted route.
2. Do not change `define` or `ship` pipeline contracts. That work belongs to Feature `059`.
3. Do not add GitHub issue Discovery or `/gwrk issues`. That work belongs to Feature `060`.

## 2. User Scenarios and Testing

### US-001 Pure OAuth-Safe Deep-Link Builder

Priority is P0. Implements FR-001.

Slack commands and App Home need canonical Uniform Resource Locator (URL) builders in `src/domain/deep-links.ts`. Every URL uses query parameters on `/` with an explicit HTTPS or localhost origin. Private repository slugs and secrets never appear in generated URLs.

Independent test: call every builder in `src/domain/deep-links.ts` with HTTPS and localhost origins. Test invalid origins and embedded credentials. Also test traversal segments and private repo slugs. Assert exact query strings and `null` returns on invalid input.

#### Acceptance Scenarios (US-001)

1. Given valid HTTPS and localhost origins with portfolio and project parameters. When `src/domain/deep-links.ts` builds canonical URLs, then:
   - `pnpm vitest run src/domain/deep-links.test.ts -t "FR-001: builds canonical OAuth-safe query-param deep links on root path"` exits 0
2. Given remote HTTP origins or credentials in URLs or private repo slugs. When `src/domain/deep-links.ts` validates inputs, then:
   - `pnpm vitest run src/domain/deep-links.test.ts -t "FR-001: rejects unsafe origins and excludes private repo slugs and secrets"` exits 0

### US-002 Slack Plan Features and Feature Status Formatters

Priority is P0. Implements FR-002 and FR-003.

Pure helpers in `src/domain/slack-routing.ts` and `src/domain/slack-status.ts` authorize `/gwrk plan features` as `read` access. The `formatSlackPlanFeaturesBlocks` helper caps open Initiatives at 10 rows and adds a server catalog link. The `formatSlackFeatureStatusBlocks` helper caps phases at 6 and shows open PR state. It also includes the latest run verdict and an Initiative detail link. The `formatSlackStatusBlocks` helper surfaces up to 5 open Initiatives or falls back to the 3 most recently shipped IDs. It also adds a `/gwrk status <id>` hint and catalog link. Under `metadata-only`, formatters emit counts and safe project-slug links only.

Independent test: run unit tests on `SlackPlanSubcommandSchema` and `requiredAccessForSlackCommand`. Test all three formatters across open sets and all-shipped sets. Also test oversized lists and `metadata-only` canaries.

#### Acceptance Scenarios (US-002)

1. Given `"features"` passed to `SlackPlanSubcommandSchema` and `requiredAccessForSlackCommand`. When Role-Based Access Control (RBAC) runs, then:
   - `pnpm vitest run src/domain/slack-routing.plan.test.ts -t "FR-002: authorizes plan features as read access"` exits 0
2. Given open Initiatives and all-shipped projects plus `metadata-only` canaries. When Slack status formatters run, then:
   - `pnpm vitest run src/domain/slack-status.test.ts -t "FR-003: formats plan features, feature detail, and open-first status with deep links and metadata-only redaction"` exits 0

### US-003 Slack `/gwrk plan features` and Plan-Backed `/gwrk status <feature>`

Priority is P0. Implements FR-004 and FR-005.

An operator runs `/gwrk plan features` in Slack to list open Initiatives capped at 10 rows. The reply links to `?project=<slug>&view=initiatives&stage=open`. Running `/gwrk status <feature>` reads `PlanStore` plus open PRs and recent runs. It links to the Initiative detail page while preserving symlink confinement and `metadata-only` privacy.

Independent test: invoke `handleSlashCommand` for `/gwrk plan features` and `/gwrk status <feature>`. Also test bare `/gwrk status` and `/gwrk help`. Seed `PlanStore` with open PRs and runs. Test both `full` and `metadata-only` projects with a configured `portalOrigin`.

#### Acceptance Scenarios (US-003)

1. Given a project with open and shipped Initiatives in `PlanStore` and a valid `portalOrigin`. When `/gwrk plan features` and `/gwrk help` run, then:
   - `pnpm vitest run src/server/slack-commands.plan-status.test.ts -t "FR-004: serves /gwrk plan features defaulting to open stages with catalog deep link"` exits 0
2. Given a feature in `PlanStore` with phases and runs plus a symlink escape fixture. When `/gwrk status <feature>` runs, then:
   - `pnpm vitest run src/server/slack-commands.plan-status.test.ts src/server/slack-commands.test.ts -t "FR-005: backs /gwrk status <feature> with PlanStore, open PRs, runs, and detail deep link"` exits 0

### US-004 Deep-Linked `/gwrk adr list` and `/gwrk logs` plus Open-First App Home

Priority is P0. Implements FR-006 and FR-007.

The `/gwrk adr list` command shows a Proposed and Decided ADR summary with a Decisions link instead of 2,900-character truncation. The `/gwrk logs <feature>` command shows the latest run verdict and links to the server log viewer. Slack App Home displays open Initiatives first and falls back to the 3 most recently shipped IDs. App Home also includes an authenticated portal link button.

Independent test: run `/gwrk adr list` on a large index and `/gwrk logs <feature>` on verified manifests. Call `buildHomeTab` with 15 features where `001` through `012` are shipped and `013` through `015` are open. Also test an all-shipped fixture and `portalOrigin`.

#### Acceptance Scenarios (US-004)

1. Given a large `.gwrk/decisions/index.md` and verified ship run manifests with `portalOrigin`. When `/gwrk adr list` and `/gwrk logs <feature>` run, then:
   - `pnpm vitest run src/server/slack-commands.plan-status.test.ts -t "FR-006: adds Proposed/Decided summary to adr list and server deep links to adr list and logs"` exits 0
2. Given App Home fixtures with open Initiatives and all-shipped fallback plus `portalOrigin`. When `buildHomeTab` runs, then:
   - `pnpm vitest run src/server/slack-home.test.ts -t "FR-007: shows open Initiatives first with recent-shipped fallback and portal button"` exits 0

### US-005 OAuth-Safe Query Router and Public Portal Preservation

Priority is P0. Implements FR-008.

Opening a Slack deep link on `/` dismisses the splash screen automatically. When unauthenticated, the portal saves the query string in `sessionStorage` and routes sign-in through `/oauth2/start`. After `GET /api/auth/session` returns HTTP 200, the portal restores the saved query string and opens the target view. Every public view and logout Cross-Site Request Forgery (CSRF) flow keeps passing. Those public views are `Splash` and `#home` plus `#foxtrot` and `#guides` plus `#api` and `#session`.

Independent test: mount regenerated `LOGIN_ENTRY` in `src/server/routes/portal-html.test.ts` with deep-link query strings. Verify splash auto-dismissal and `sessionStorage` restore. Confirm legacy public tests and `pnpm test:portal-links` pass.

#### Acceptance Scenarios (US-005)

1. Given regenerated `LOGIN_ENTRY` opened with a query-param deep link before and after sign-in. When the router runs, then:
   - `pnpm vitest run src/server/routes/portal-html.test.ts -t "FR-008: routes query-param deep links, auto-dismisses splash, and preserves target across OAuth via sessionStorage"` exits 0
2. Given regenerated `src/server/routes/portal-html.ts` and `scripts/build-portal.py`. When link integrity and portal tests run, then:
   - `pnpm test:portal-links && pnpm vitest run src/server/routes/portal-html.test.ts` exits 0

### US-006 Level 0 Portfolio and Level 1 Project Workspace Views

Priority is P0. Implements FR-009.

Authenticated users on `gwrk.gforge.ai` view Level 0 Portfolio (`?view=portfolio`) showing the Cross-Project Judgment queue and Enrolled Projects grid from `GET /api/projects`. Level 1 Project Workspace (`?project=<slug>&view=...`) provides semantic `<nav>` tabs with `aria-current="page"`. Tabs cover Overview and filterable Initiatives (`@container` stacked cards). Tabs also cover Build Plan waves and Decisions ADRs plus Signals runs.

Independent test: mount `LOGIN_ENTRY` with mocked Feature `057` JSON responses for `/api/projects` and `/api/plan/*`. Also mock `/api/decisions` and `/api/runs`. Assert rendered views and `aria-current="page"`. Assert stage filters and Cross-Site Scripting (XSS) escaping. Confirm zero external Content Delivery Network (CDN) URLs.

#### Acceptance Scenarios (US-006)

1. Given mocked Feature `057` responses for Level 0 Portfolio and all five Level 1 tabs. When the authenticated portal renders each view, then:
   - `pnpm vitest run src/server/routes/portal-html.test.ts -t "FR-009: renders authenticated Level 0 Portfolio and Level 1 Project Workspace views from Feature 057 APIs"` exits 0

### US-007 Level 2 and Level 3 Initiative Detail and Run Log Viewer

Priority is P0. Implements FR-010.

Authenticated users open `?project=<slug>&initiative=<id>` with optional `phase` and `run` parameters. Native `<details>` disclosures expand Phases into Tasks with `1:1` Gate metadata (`# AUTHORED` and exit code). Tracked Commitments (`AX-003`) appear alongside an Execution Runs viewer fetching redacted `logSnippet` data from `GET /api/runs?project=<slug>&runId=<runId>`. Deep-linked `phase` and `run` targets open automatically.

Independent test: mount `LOGIN_ENTRY` with `?project=gwrk&initiative=057-remote-phone-home&phase=phase-02&run=14552`. Mock `GET /api/plan/features/:featureId` and `GET /api/runs?runId=`. Assert auto-opened `<details>` and Gate badges. Assert Commitment rows and redacted log output plus HTTP 404 fallback.

#### Acceptance Scenarios (US-007)

1. Given mocked `GET /api/plan/features/:featureId` and `GET /api/runs?runId=` responses for a deep-linked Initiative. When Level 2 and Level 3 render, then:
   - `pnpm vitest run src/server/routes/portal-html.test.ts -t "FR-010: renders Level 2 and Level 3 Initiative detail with phases, 1:1 gates, commitments, and run log viewer"` exits 0

### US-008 Portal Build and Full Verification

Priority is P0. Implements FR-011 and FR-012.

Domain modules pass `src/architecture.test.ts`. `pnpm build:portal` regenerates `src/server/routes/portal-html.ts` cleanly. All test suites and `pnpm test:portal-links` pass. `pnpm build` and `pnpm lint` plus `gwrk define adr --check` pass with zero errors. `src/domain/auth-policy.ts` remains untouched.

Independent test: run the portal generator and link integrity test. Also run Vitest suites and TypeScript build. Finish with Biome lint and the ADR citation checker.

#### Acceptance Scenarios (US-008)

1. Given all Phase 1 through Phase 4 changes and regenerated `portal-html.ts`. When every gate runs, then:
   - `pnpm build:portal && pnpm test:portal-links && pnpm vitest run src/domain/deep-links.test.ts src/domain/slack-status.test.ts src/domain/slack-routing.plan.test.ts src/server/slack-commands.plan-status.test.ts src/server/slack-commands.test.ts src/server/slack-home.test.ts src/server/routes/portal-html.test.ts src/architecture.test.ts && pnpm build && pnpm lint && node dist/cli.js define adr --check` exits 0

## 3. Functional Requirements

### FR-001 Pure Deep-Link Builder in `src/domain/deep-links.ts`

Fulfills: US-001.

Create `src/domain/deep-links.ts` and re-export it from `src/domain/index.ts`. Keep the module pure with zero adapter or filesystem imports (`ADR-011`).

1. Validate explicit origins via `normalizePortalOrigin`:
   - Accept `https://<host>[:port]` origins.
   - Accept loopback `http://localhost[:port]` and `http://127.0.0.1[:port]` plus `http://[::1][:port]` for local development.
   - Reject remote `http://` hosts and embedded userinfo credentials.
   - Reject non-root paths and query strings plus fragments.
   - Reject whitespace and control characters.
   - Return `null` when the origin is missing or invalid.
2. Emit canonical query-parameter URLs on `/` (`<origin>/?...`). These URLs match `HOSTED_ROUTE_TABLE` (`browser_entry`) and survive mobile Google OAuth redirects (`ADR-014`):

| Builder Target | Canonical Query String on `/` | Optional Parameters |
|---|---|---|
| Portfolio | `?view=portfolio` | None |
| Project overview | `?project=<slug>&view=overview` | None |
| Initiatives catalog | `?project=<slug>&view=initiatives&stage=<open\|all>` | `stage` defaults to `"open"` |
| Initiative detail | `?project=<slug>&initiative=<id>` | `phase` (`phaseId`), `run` (`runId`) |
| Build plan | `?project=<slug>&view=plan` | None |
| Decisions | `?project=<slug>&view=decisions` | `status` (`"Proposed"` or `"Decided"`) |
| Signals | `?project=<slug>&view=signals` | None |

3. Validate query values before serialization:
   - `project` matches `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`. Reject path separators and traversal segments (`..`) plus private repo slugs (`owner/repo`).
   - `initiative` matches `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$`.
   - `phase` matches `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`.
   - `run` matches positive integer IDs (`^[1-9][0-9]{0,15}$`).
4. Never emit private repo slugs or bearer tokens in any URL. Never emit API keys or secret query parameters.

#### Error States (FR-001)

| Condition | Behavior | Code |
|---|---|---|
| Origin is missing, malformed, remote `http://`, or has userinfo | Returns `null` without throwing | N/A |
| `project` contains `/` or `..` | Returns `null` without emitting an unsafe URL | N/A |
| Required `initiative` fails validation | Returns `null` | N/A |
| Optional `phase`, `run`, or `status` fails validation | Omits invalid parameter cleanly | N/A |

### FR-002 Extend `SlackPlanSubcommandSchema` and Slack Routing Permissions

Fulfills: US-002.

1. Add `"features"` to `SlackPlanSubcommandSchema` in `src/domain/slack-status.ts`.
2. Update `requiredAccessForSlackCommand("plan", subarg)` in `src/domain/slack-routing.ts` to return `"read"` for `"features"`. Preserve `"operate"` for `"sync"` and `"maintain"` for unknown subarguments.

#### Error States (FR-002)

| Condition | Behavior | Code |
|---|---|---|
| Viewer runs `/gwrk plan features` | Authorized under `"read"` access | Allowed |
| Viewer runs `/gwrk plan sync` | Denied with `INSUFFICIENT_ROLE` | Ephemeral warn |
| Unknown subargument `/gwrk plan bogus` | Requires `"maintain"` access | Denied for non-maintainers |

### FR-003 Pure Slack Formatters for Plan Features and Feature Status

Fulfills: US-002.

Extend `src/domain/slack-status.ts` using `src/domain/deep-links.ts`. Enforce strict `< 3000` character mrkdwn caps (`SLACK_MRKDWN_TARGET_LIMIT = 2900`) on every block.

1. Add `formatSlackPlanFeaturesBlocks(input, options)`:
   - Show open Initiatives by default (`IN_PROGRESS` and `DEFINED` plus `SPECIFIED` and `PLANNED`). Support `stage === "all"` when requested.
   - Cap rows at 10 with an explicit `... and N more` remainder line.
   - Under `metadataOnly: true`, emit aggregate stage counts only. Never include Initiative IDs or titles or repo slugs.
   - Append a Slack link to `/?project=<slug>&view=initiatives&stage=<stage>` when `portalOrigin` and `projectSlug` validate.
2. Add `formatSlackFeatureStatusBlocks(input, options)`:
   - Show Initiative ID and lifecycle stage plus total Story Points (SP).
   - Cap phases at 6 with an explicit remainder count.
   - Include open PR status and latest run verdict plus optional active dispatch status.
   - Under `metadataOnly: true`, omit Initiative titles and phase names. Also omit PR URLs and branch names plus raw error text. Link to `/?project=<slug>&view=overview` instead of exposing a private Initiative slug.
   - Under `metadataOnly: false`, link to `/?project=<slug>&initiative=<id>` when `portalOrigin` validates.
3. Update `formatSlackStatusBlocks(snapshot, options)` for bare `/gwrk status`:
   - Keep `blocks[0].text.text` opening with `*System Resources:* CPU <cpu>%, MEM <mem>%`.
   - Keep the four ontology sections in order. Those sections are System Resources and Project then Judgment then Initiatives and Phases then Agent and Signals.
   - Surface up to 5 open Initiatives in Initiatives and Phases. When zero Initiatives are open, fall back to the 3 most recently shipped IDs sorted descending.
   - Add a `/gwrk status <id>` hint and a canonical server catalog link (`/?project=<slug>&view=initiatives&stage=open` or `stage=all`).
   - Under `metadataOnly: true`, omit Initiative IDs and titles while retaining counts and the safe project-slug catalog link.

#### Error States (FR-003)

| Condition | Behavior | Code |
|---|---|---|
| Rows exceed 10 features or 6 phases | Clamps list with remainder count under 3,000 chars | N/A |
| `portalOrigin` is absent or invalid | Omits link cleanly without broken markup | N/A |
| `metadataOnly: true` with canary values | Emits counts and safe project-slug link with zero canaries | N/A |

### FR-004 Wire `/gwrk plan features` and Update `/gwrk help`

Fulfills: US-003.

1. Handle `sub === "features"` inside the `plan` command in `src/server/slack-commands.ts`. Default `args[1]` to `"open"` and accept `"all"`.
2. Lazily hydrate `PlanStore` via `hydratePlanStoreIfEmpty(projectId, checkout, context.db)`. Render features through `formatSlackPlanFeaturesBlocks` with a deep link to `/?project=<slug>&view=initiatives&stage=open` (or `all`).
3. Add `features` to `/gwrk help` and to the unknown `/gwrk plan` subcommand message.
4. Add `portalOrigin?: string` to `CommandContext`. Wire it from `startSlackApp` (`src/server/slack.ts`) using `config.server.auth?.publicOrigin ?? process.env.GWRK_AUTH_PUBLIC_ORIGIN`.

#### Error States (FR-004)

| Condition | Response | Code |
|---|---|---|
| Invalid stage on `/gwrk plan features <bad>` | Ephemeral warning listing `open` or `all` | Ephemeral warn |
| `PlanStore` empty after lazy hydration | Ephemeral guidance to run `/gwrk plan sync` or `gwrk plan init` | Ephemeral warn |
| Zero open Initiatives for `stage=open` | Ephemeral summary with `stage=all` catalog link | Ephemeral OK |

### FR-005 Upgrade `/gwrk status <feature>` to PlanStore and Deep Link

Fulfills: US-003.

Upgrade the `featureId` branch of `status` in `src/server/slack-commands.ts`:

1. Resolve `lookupFeatureId` via checkout-confined `resolveScopedSlackFeature` when a verified checkout exists. Fall back to project-scoped `PlanStore` lookup only when no checkout is present. Always refuse symlink escapes inside a present checkout.
2. Lazily hydrate `PlanStore` via `hydratePlanStoreIfEmpty(projectId, checkout, context.db)`. Load the matching feature and its phases.
3. Read open PRs via `listOpenPrs(projectId, context.db)` filtered to `lookupFeatureId`. Read recent runs via `listRuns(lookupFeatureId, projectId, context.db)`. Keep live dispatch state and verified disk run manifests.
4. When the feature exists in `PlanStore`, render via `formatSlackFeatureStatusBlocks` with the Initiative detail deep link. Keep `*System Resources:*` in `blocks[0]`.
5. When the feature is absent from `PlanStore`, preserve legacy dispatch output (`*Feature <id>:* <status> (<phase>)`) and run history. Also keep `No dispatch runs found` and disk run counts. Attach a deep link when `portalOrigin` and `projectSlug` validate.
6. Enforce `metadata-only` redaction when `enrolledProject.notificationPolicy === "metadata-only"`.
7. Pass open Initiatives and recent shipped fallback IDs into `formatSlackStatusBlocks` for bare `/gwrk status`. Also pass `portalOrigin`.

#### Error States (FR-005)

| Condition | Response | Code |
|---|---|---|
| Symlink replaces feature directory or run file inside checkout | Refuses foreign reads without exposing foreign data | Ephemeral OK |
| Feature absent from `PlanStore`, queue, and runs DB | Reports `*Feature <id>:* No dispatch runs found.` | Ephemeral OK |
| `notificationPolicy === "metadata-only"` | Redacts private titles, PR URLs, and raw errors | Ephemeral OK |

### FR-006 Deep Links and Summaries for `/gwrk adr list` and `/gwrk logs`

Fulfills: US-004.

1. Upgrade `/gwrk adr list` in `src/server/slack-commands.ts`:
   - Keep strict checkout confinement via `scopedFeaturePath(context.projectRoot, ".gwrk", "decisions", "index.md")`.
   - When the index holds standard ADR table rows, render a structured Proposed and Decided summary instead of raw `content.slice(0, 2900)` truncation. List Proposed ADRs first with `/gwrk adr decide <id>` guidance. Summarize Decided ADRs with a count and bounded list.
   - Append deep links to `/?project=<slug>&view=decisions` when `portalOrigin` validates. Add `status=Proposed` when Proposed ADRs exist.
   - When the index holds non-tabular plain text, return bounded text plus the deep link to preserve existing checkout-isolation tests.
   - Under `metadata-only`, emit Proposed and Decided counts plus the safe Decisions link only.
2. Upgrade `/gwrk logs <feature>` and `buildSlackLogResponse` in `src/server/slack-commands.ts`:
   - Keep strict checkout confinement for `specs/<feature>/.gwrk/runs/*.json`.
   - Report latest run verdict fields including status and phase plus agent and duration. Include gate result and review verdict when present.
   - Resolve the latest matching SQLite run ID via `listRuns` when available and append a deep link to `/?project=<slug>&initiative=<id>[&run=<runId>]`.
   - Under `metadata-only`, redact identifying filenames and feature details. Emit run verdict status and a safe link to `/?project=<slug>&view=signals`.

#### Error States (FR-006)

| Condition | Response | Code |
|---|---|---|
| `.gwrk/decisions/index.md` missing or symlinked outside checkout | Reports missing decision index without reading foreign files | Ephemeral OK |
| `specs/<feature>/.gwrk/runs/` missing or has no matching phase logs | Reports existing no-logs message | Ephemeral OK |
| Run JSON is malformed | Reports `_Could not parse log file._` | Ephemeral OK |

### FR-007 Open-First Slack App Home with Portal Link Button

Fulfills: US-004.

Update `src/server/slack-home.ts` and `src/server/slack.ts`:

1. Accept optional `db?: Database.Database` and `portalOrigin?: string` in `buildHomeTab` and `registerSlackHomeHandler`. Wire both from `startSlackApp`.
2. In `📐 *Plan DAG Status*` for `activeProject`:
   - Instantiate `new PlanStore(activeProject.projectId, options?.db)`.
   - Order open Initiatives first by stage priority (`IN_PROGRESS` then `DEFINED` then `SPECIFIED` then `PLANNED`) and descending numeric ID. Show up to 10 open Initiatives with a remainder line if more exist.
   - When zero open Initiatives exist, fall back to the 3 most recently shipped Initiatives sorted descending instead of slicing `001` through `010`.
   - Under `metadata-only`, show aggregate lifecycle counts only with zero feature IDs or titles.
3. When `portalOrigin` validates via `normalizePortalOrigin`:
   - Add an `actions` block containing a URL button labeled `Open Portal`. Point it to `/?project=<slug>&view=overview` when an active project is selected, or `/?view=portfolio` otherwise.
4. Preserve all existing App Home sections and role visibility gating. Keep `select_home_project` behavior unchanged.

#### Error States (FR-007)

| Condition | Behavior | Code |
|---|---|---|
| `PlanStore.isEmpty()` is true | Renders `_No active plans._` | HomeView OK |
| `portalOrigin` is absent or invalid | Omits portal URL button cleanly | HomeView OK |
| Active project is `metadata-only` | Renders aggregate counts only | HomeView OK |

### FR-008 Query Router and OAuth Target Preservation

Fulfills: US-005.

Update `scripts/build-portal.py` and regenerate `src/server/routes/portal-html.ts` via `pnpm build:portal`:

1. Keep every public portal view intact (`Splash` and `#home` plus `#foxtrot` and `#guides` plus `#api` and `#session`). Keep existing DOM IDs and logout CSRF retry behavior. Preserve OpenAPI 3.1 wire contracts and zero external CDN fetches (`TC-001`).
2. Add a client-side query-parameter router on `/`. Parse `view` and `project` plus `stage` and `status`. Also parse `initiative` and `phase` plus `run`.
   - Treat URLs containing `view` or `project` or `initiative` query parameters as deep links.
   - Auto-dismiss the splash curtain (`data-dismissed="true"`) on any deep link.
   - Update URL state using `history.pushState` or `history.replaceState` with canonical `/?...` strings.
3. Preserve deep-link targets across `/oauth2/start` Google OAuth sign-in:
   - Guard all `sessionStorage` and `window.location.search` access so private browsing and existing Node `vm` test harnesses never throw.
   - When unauthenticated on a deep-linked query URL, store the sanitized query string in `sessionStorage` (`gwrk_post_auth_query`). Show a sign-in gate panel linking to `/oauth2/start`.
   - After `GET /api/auth/session` returns HTTP 200, restore any saved `gwrk_post_auth_query` when the current URL has no explicit query target. Clear the key and render the restored view.
   - On bare `/` with no query target and HTTP 200 session, expose the `Portfolio` navigation tab while preserving existing `portal-html.test.ts` assertions.
4. Update `validate_portal_links` in `scripts/build-portal.py` and `tests/portal/test_link_integrity.py` only as needed to permit safe root query-parameter links (`?view=portfolio` or `/?view=portfolio`). Continue rejecting unserved paths and relative `.html` hrefs plus missing anchors.

#### Error States (FR-008)

| Condition | Behavior | Code |
|---|---|---|
| `sessionStorage` unavailable or throws | Degrades safely without crashing | N/A |
| Stored query string is malformed or unsafe | Clears stored value and falls back to default view | N/A |
| Unserved internal path or relative `.html` href in HTML | Fails `pnpm build:portal` and `pnpm test:portal-links` | Exit 1 |

### FR-009 Authenticated Level 0 Portfolio and Level 1 Project Workspace UI

Fulfills: US-006.

Implement Level 0 Portfolio and Level 1 Project Workspace in `scripts/build-portal.py` matching the Solarized TUI design in `gwrk-portfolio-ui-mockup.html`. Fetch Feature `057` APIs with `credentials: "same-origin"` (`ADR-014`).

1. Level 0 Portfolio (`?view=portfolio`):
   - Fetch `GET /api/projects`.
   - Render summary KPI cards for Judgment Queue and Open Initiatives plus Active Agents and Enrolled Projects.
   - Render the Cross-Project Judgment queue (`AX-004`) aggregating open PRs and proposed ADRs plus failed runs with direct deep links.
   - Render the Enrolled Projects grid with slug and repo slug plus trunk branch. Include policy badge and drift badge plus open versus total counts and active agents. Add workspace links.
   - Provide a Project Switcher listing authorized projects.
2. Level 1 Project Workspace (`?project=<slug>&view=overview|initiatives|plan|decisions|signals`):
   - Render breadcrumbs and a canonical URL bar with a copy button.
   - Render semantic `<nav aria-label="Project workspace">` with `aria-current="page"` on the active tab.
   - Overview tab: combine project counts and open features (`GET /api/plan/features?project=<slug>&stage=open`). Also fetch proposed ADRs (`GET /api/decisions?project=<slug>&status=Proposed`) and recent runs (`GET /api/runs?project=<slug>&limit=10`).
   - Initiatives tab: fetch `GET /api/plan/features?project=<slug>&stage=<stage>&q=<q>`. Render stage filter pills (`open` through `SHIPPED`) and a live search input. Render a semantic `<table>` inside a `container-type: inline-size` wrapper that stacks into labeled cards under `@container (width < 640px)`.
   - Build Plan tab: fetch `GET /api/plan/waves?project=<slug>` and `GET /api/plan/verify?project=<slug>`. Render wave columns with clickable phase links plus drift discrepancies and status inversions.
   - Decisions tab: fetch `GET /api/decisions?project=<slug>&status=<all|Proposed|Decided>`. Render status filters and index freshness plus citation check verdict. Render the ADR table with `/gwrk adr decide <id>` hints for Proposed ADRs (`AX-004`).
   - Signals tab: fetch `GET /api/runs?project=<slug>`. Render a responsive runs table linking each run ID to Level 3 run detail.
3. Escape all API-sourced strings with HTML entity escaping before DOM insertion to prevent XSS.
4. Load zero external CDN scripts or stylesheets or fonts (`TC-001`).

#### Error States (FR-009)

| Condition | UI State | Code |
|---|---|---|
| API returns HTTP 401 | Saves query in `sessionStorage` and shows `/oauth2/start` sign-in prompt | HTTP 401 |
| API returns HTTP 403 | Shows role-denial notice without leaking other projects | HTTP 403 |
| API returns HTTP 404 or 5xx, or network throws | Shows error banner with Portfolio link and zero unhandled rejections | HTTP 404/5xx |
| Zero authorized projects or zero matching rows | Shows clean empty-state notice | HTTP 200 |

### FR-010 Level 2 and Level 3 Initiative Detail

Fulfills: US-007.

Implement Level 2 and Level 3 views (`?project=<slug>&initiative=<id>[&phase=<phaseId>][&run=<runId>]`) in `scripts/build-portal.py`:

1. Fetch `GET /api/plan/features/:featureId?project=<slug>` using `credentials: "same-origin"`.
2. Render the Initiative header with ID and lifecycle stage badge plus total SP. Include open PR badges and a `/gwrk status <id>` CLI hint.
3. Render Phases with native `<details>` disclosures:
   - Auto-open and highlight (`data-highlighted="true"`) the phase matching `?phase=<phaseId>`. Also auto-open active `IN_PROGRESS` and `DEFINED` phases.
   - Inside each Phase, render Tasks with `id` and `title` plus `status` and `sp`. Attach `1:1` Gate metadata (`AX-001` and `AX-002` plus `AX-006`). Show gate path and existence state plus `# AUTHORED` badge. Show latest exit code badge (`EXIT 0` or `EXIT 1` or `PENDING`).
4. Render tracked Commitments (`AX-003`) from `response.commitments` with kind and path plus existence badge.
5. Render Execution Runs with native `<details>` disclosures:
   - List `recentRuns` with run ID and phase plus agent and duration. Include exit code and gate result plus review verdict.
   - Auto-open and highlight the run matching `?run=<runId>`.
   - Fetch `GET /api/runs?project=<slug>&runId=<runId>` and render the bounded redacted `logSnippet` inside an escaped `<pre><code>` block.
6. Render zero UI actions that ratify ADRs or merge protected branches (`AX-004`).

#### Error States (FR-010)

| Condition | UI State | Code |
|---|---|---|
| `GET /api/plan/features/:featureId` returns HTTP 404 | Shows Initiative-not-found notice with link back to Initiatives | HTTP 404 |
| `GET /api/runs?runId=` returns HTTP 404 or `logSnippet` is `null` | Shows `_Log output unavailable for this run._` | HTTP 200/404 |
| Initiative has zero phases, commitments, or runs | Shows clean empty-section message | HTTP 200 |

### FR-011 Portal Generation and Regression Verification

Fulfills: US-008.

1. Regenerate `src/server/routes/portal-html.ts` via `pnpm build:portal`.
2. Pass every existing and new test in `src/server/routes/portal-html.test.ts` and `tests/portal/test_link_integrity.py`.

#### Error States (FR-011)

| Condition | Behavior | Code |
|---|---|---|
| Generated HTML contains secret token, canary string, or invalid link | `pnpm build:portal` exits non-zero | Exit 1 |
| Link contract test fails | `pnpm test:portal-links` exits non-zero | Exit 1 |

### FR-012 Hexagonal Purity and Non-Goal Enforcement

Fulfills: US-008.

1. `src/domain/deep-links.ts` and `src/domain/slack-status.ts` plus `src/domain/slack-routing.ts` pass `src/architecture.test.ts` (`ADR-011`).
2. Slack commands and App Home plus portal fetches isolate data strictly per authorized project and enforce `metadata-only` redaction.
3. Preserve explicit non-goals. Make zero edits to `src/domain/auth-policy.ts`. Leave `define` and `ship` pipeline contracts (`059`) plus GitHub issue Discovery (`060`) untouched.
4. Pass `pnpm build` and `pnpm lint`. Also pass `pnpm test:portal-links` and `pnpm build:portal` plus `node dist/cli.js define adr --check`.

## 4. Technical Constraints

| ID | Constraint | Requirement |
|---|---|---|
| TC-001 | Air-gapped default | Zero external CDN assets in generated HTML and offline deterministic tests |
| TC-002 | Fail-fast config | Invalid origins, bad query segments, and unauthorized calls fail closed |
| TC-003 | TypeScript only | Strict ESM ES2022 TypeScript in `src/` with zero Biome lint errors |
| TC-004 | Hexagonal boundaries | Domain modules pass `src/architecture.test.ts` with zero adapter imports (`ADR-011`) |
| TC-005 | OAuth-safe query links | All portal deep links use query parameters on `/` (`ADR-014`) |
| TC-006 | Privacy and Slack bounds | Blocks stay under 3,000 chars and `metadata-only` emits counts only |
| TC-007 | Accessibility and native HTML | Semantic `<nav aria-current="page">`, `@container` tables, `<details>`, XSS escaping |
| TC-008 | Backward compatibility | Existing public portal views, logout tests, link tests, and Slack tests pass |
| TC-009 | Explicit non-goals | No changes to `auth-policy.ts`, `059` pipeline contracts, or `060` issues |

## 5. Testing Requirements

Every new behavior follows observed RED tests before GREEN implementation (`ADR-005`, `ADR-013`). All tests run offline with local fixtures and mocked fetch handlers.

| TR ID | Target File and Module | Behavioral Assertions |
|---|---|---|
| TR-001 | `src/domain/deep-links.test.ts` (`deep-links.ts`) | Validates all canonical `/` query-param URLs, HTTPS and localhost origins, and unsafe input rejection |
| TR-002 | `src/domain/slack-routing.plan.test.ts` (`slack-routing.ts`) | Asserts `"read"` access for `/gwrk plan features` and fail-closed unknown subargs |
| TR-003 | `src/domain/slack-status.test.ts` (`slack-status.ts`) | Asserts 10-row features cap, 6-phase cap, 5-open plus 3-shipped fallback, links, and redaction |
| TR-004 | `src/server/slack-commands.plan-status.test.ts` (`plan features`) | Verifies `PlanStore` open-stage default, `all` stage, catalog link, redaction, and `/gwrk help` |
| TR-005 | `src/server/slack-commands.plan-status.test.ts` and `slack-commands.test.ts` (`status`) | Verifies `PlanStore`, open PRs, runs, detail link, symlink confinement, and legacy fallback |
| TR-006 | `src/server/slack-commands.plan-status.test.ts` and `slack-commands.test.ts` (`adr`, `logs`) | Verifies Proposed and Decided ADR summary, checkout isolation, log verdict, and deep links |
| TR-007 | `src/server/slack-home.test.ts` (`slack-home.ts`) | Verifies open-first ordering, 3-shipped fallback, `metadata-only` redaction, and portal button |
| TR-008 | `src/server/routes/portal-html.test.ts` (query router) | Verifies splash auto-dismiss, OAuth `sessionStorage` restore, and all legacy public and logout tests |
| TR-009 | `src/server/routes/portal-html.test.ts` (Level 0 and Level 1) | Verifies `/api/projects` through `/api/runs` views, `aria-current="page"`, filters, `@container`, XSS |
| TR-010 | `src/server/routes/portal-html.test.ts` (Level 2 and Level 3) | Verifies `<details>` disclosures, `1:1` Gate metadata, Commitments, redacted log viewer, 404 fallback |
| TR-011 | `tests/portal/test_link_integrity.py` (`build-portal.py`) | Verifies safe query-param links pass while bad paths and relative `.html` hrefs fail |
| TR-012 | `src/architecture.test.ts` and repo gates | Verifies `ADR-011` boundaries, `pnpm build`, `pnpm lint`, `pnpm build:portal`, ADR check |

## 6. Coverage Matrix

| User Story | Functional Requirements | Tested by TR |
|---|---|---|
| US-001 | FR-001 | TR-001, TR-012 |
| US-002 | FR-002, FR-003 | TR-002, TR-003, TR-012 |
| US-003 | FR-004, FR-005 | TR-004, TR-005 |
| US-004 | FR-006, FR-007 | TR-006, TR-007 |
| US-005 | FR-008 | TR-008, TR-011 |
| US-006 | FR-009 | TR-009, TR-011 |
| US-007 | FR-010 | TR-010, TR-011 |
| US-008 | FR-011, FR-012 | TR-011, TR-012 |
