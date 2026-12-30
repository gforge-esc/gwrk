# Gap Matrix: 058 Portfolio Portal UI and Slack Deep Links (Phases 1–2)

Coverage matrix mapping Phase 1 and Phase 2 requirements of `058-portfolio-portal-ui-and-slack-deep-links` to RED unit, integration, and architecture test files. Phases 3 and 4 test files are generated in their respective phase runs.

| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|---|---|---|---|---|---|
| FR-001 | Pure deep-link builder validating HTTPS and loopback origins, query parameters on /, and rejecting unsafe inputs and private repo slugs | unit | src/domain/deep-links.test.ts | ✅ | |
| FR-002 | Extend SlackPlanSubcommandSchema with features and authorize /gwrk plan features as read access with fail-closed unknown subargs | unit | src/domain/slack-routing.plan.test.ts | ✅ | |
| FR-003 | Pure Slack formatters for plan features (10-row cap), feature status (6-phase cap), open-first status (5-open and 3-shipped fallback), deep links, and metadata-only redaction under 3000 chars | unit | src/domain/slack-status.test.ts | ✅ | |
| FR-004 | Wire /gwrk plan features (open default, all stage, lazy hydration, invalid stage, empty guidance), /gwrk help, and CommandContext.portalOrigin via startSlackApp | integration | src/server/slack-commands.plan-status.test.ts, src/server/slack-integration.test.ts | ✅ | |
| FR-005 | Upgrade /gwrk status <feature> to PlanStore with open PRs, recent runs, detail deep link, symlink escape refusal, legacy fallback, metadata-only redaction, and open-first bare status links | integration | src/server/slack-commands.plan-status.test.ts, src/server/slack-commands.test.ts | ✅ | |
| FR-006 | Proposed/Decided summary and Decisions deep link for /gwrk adr list (preserving plain-text checkout isolation) plus SQLite runId deep links and metadata-only redaction for /gwrk logs | integration | src/server/slack-commands.plan-status.test.ts, src/server/slack-commands.test.ts | ✅ | |
| FR-007 | Open-first Slack App Home ordering (10-row cap, 3-shipped fallback), metadata-only counts-only mode, Open Portal URL button, and startSlackApp db/portalOrigin forwarding | integration | src/server/slack-home.test.ts, src/server/slack-integration.test.ts | ✅ | |
| FR-012 | Hexagonal domain purity (ADR-011), per-project isolation, and metadata-only privacy redaction across domain and Slack server modules | unit / integration | src/architecture.test.ts, src/server/slack-commands.plan-status.test.ts, src/server/slack-home.test.ts | ✅ | |
| US-001 | Pure OAuth-safe deep-link builder covering canonical root query URLs and unsafe input rejection | unit | src/domain/deep-links.test.ts | ✅ | |
| US-002 | Slack plan features RBAC and pure status/feature formatters with deep links and metadata-only redaction | unit | src/domain/slack-status.test.ts | ✅ | |
| US-003 | Slack /gwrk plan features and PlanStore-backed /gwrk status <feature> with symlink confinement, open PRs, runs, and deep links | integration | src/server/slack-commands.plan-status.test.ts, src/server/slack-commands.test.ts | ✅ | |
| US-004 | Deep-linked /gwrk adr list summaries and /gwrk logs verdicts plus open-first App Home with portal button | integration | src/server/slack-commands.plan-status.test.ts, src/server/slack-home.test.ts | ✅ | |
| TR-001 | Origin normalization, segment validators, and canonical root query URL builder tests | unit | src/domain/deep-links.test.ts | ✅ | |
| TR-002 | SlackPlanSubcommandSchema features validation and requiredAccessForSlackCommand RBAC tests | unit | src/domain/slack-routing.plan.test.ts | ✅ | |
| TR-003 | Slack plan features, feature status, open-first status fallback, deep link, block bound, and canary redaction tests | unit | src/domain/slack-status.test.ts | ✅ | |
| TR-004 | /gwrk plan features open default, all stage, lazy hydration, metadata-only redaction, and /gwrk help integration tests | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| TR-005 | Plan-backed /gwrk status <feature>, open PRs, runs, detail link, bare status fallback, symlink confinement, and legacy fallback tests | integration | src/server/slack-commands.plan-status.test.ts, src/server/slack-commands.test.ts | ✅ | |
| TR-006 | /gwrk adr list Proposed/Decided summary, plain-text checkout isolation, /gwrk logs verdict, SQLite runId resolution, and deep-link tests | integration | src/server/slack-commands.plan-status.test.ts, src/server/slack-commands.test.ts | ✅ | |
| TR-007 | Open-first App Home ordering, 3-shipped fallback, metadata-only redaction, Open Portal button, and startSlackApp db/portalOrigin wiring tests | integration | src/server/slack-home.test.ts, src/server/slack-integration.test.ts | ✅ | |
| TR-012 | Architecture boundary purity checks and domain barrel export assertions for Feature 058 | unit | src/architecture.test.ts | ✅ | |
| TC-001 | Offline deterministic unit and integration tests with zero external network or CDN dependencies | unit / integration | src/domain/deep-links.test.ts, src/server/slack-commands.plan-status.test.ts | ✅ | |
| TC-002 | Fail-closed invalid origin, unsafe slug, invalid optional param, invalid stage, symlink escape, and unknown RBAC subarg handling | unit / integration | src/domain/deep-links.test.ts, src/server/slack-commands.test.ts, src/server/slack-home.test.ts | ✅ | |
| TC-003 | Strict ESM TypeScript test files compliant with Biome rules | unit / integration | src/domain/slack-status.test.ts, src/server/slack-commands.plan-status.test.ts | ✅ | |
| TC-004 | Hexagonal boundaries isolating pure domain modules with zero adapter or ambient clock imports | unit | src/architecture.test.ts | ✅ | |
| TC-005 | Canonical OAuth-safe query-parameter URLs on root path / across Slack commands and App Home | unit / integration | src/domain/deep-links.test.ts, src/server/slack-commands.plan-status.test.ts, src/server/slack-home.test.ts | ✅ | |
| TC-006 | Slack mrkdwn blocks bounded under 3000 chars and metadata-only counts-only privacy redaction across formatters, commands, and App Home | unit / integration | src/domain/slack-status.test.ts, src/server/slack-commands.plan-status.test.ts, src/server/slack-home.test.ts | ✅ | |
| TC-008 | Backward compatibility of existing Feature 056 Slack status, plan routing, checkout isolation, and App Home tests | unit / integration | src/domain/slack-status.test.ts, src/server/slack-commands.test.ts, src/server/slack-home.test.ts | ✅ | |
