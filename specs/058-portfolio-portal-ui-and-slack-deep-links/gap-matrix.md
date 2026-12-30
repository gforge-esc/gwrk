# Gap Matrix: 058 Portfolio Portal UI and Slack Deep Links (Phase 1)

Coverage matrix mapping Phase 1 requirements of `058-portfolio-portal-ui-and-slack-deep-links` to RED unit and architecture test files. Phases 2 through 4 test files are generated in their respective phase runs.

| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|---|---|---|---|---|---|
| FR-001 | Pure deep-link builder validating HTTPS and loopback origins, query parameters on /, and rejecting unsafe inputs and private repo slugs | unit | src/domain/deep-links.test.ts | ✅ | |
| FR-002 | Extend SlackPlanSubcommandSchema with features and authorize /gwrk plan features as read access with fail-closed unknown subargs | unit | src/domain/slack-routing.plan.test.ts | ✅ | |
| FR-003 | Pure Slack formatters for plan features (10-row cap), feature status (6-phase cap), open-first status (5-open and 3-shipped fallback), deep links, and metadata-only redaction under 3000 chars | unit | src/domain/slack-status.test.ts | ✅ | |
| FR-012 | Hexagonal domain purity and barrel exports for deep-links.ts, slack-status.ts, and slack-routing.ts under ADR-011 | unit | src/architecture.test.ts | ✅ | |
| US-001 | Pure OAuth-safe deep-link builder covering canonical root query URLs and unsafe input rejection | unit | src/domain/deep-links.test.ts | ✅ | |
| US-002 | Slack plan features RBAC and pure status/feature formatters with deep links and metadata-only redaction | unit | src/domain/slack-status.test.ts | ✅ | |
| TR-001 | Origin normalization, segment validators, and canonical root query URL builder tests | unit | src/domain/deep-links.test.ts | ✅ | |
| TR-002 | SlackPlanSubcommandSchema features validation and requiredAccessForSlackCommand RBAC tests | unit | src/domain/slack-routing.plan.test.ts | ✅ | |
| TR-003 | Slack plan features, feature status, open-first status fallback, deep link, block bound, and canary redaction tests | unit | src/domain/slack-status.test.ts | ✅ | |
| TR-012 | Architecture boundary purity checks and domain barrel export assertions for Feature 058 Phase 1 | unit | src/architecture.test.ts | ✅ | |
| TC-001 | Offline deterministic unit tests with zero external network or CDN dependencies | unit | src/domain/deep-links.test.ts | ✅ | |
| TC-002 | Fail-closed invalid origin, unsafe slug, invalid optional param, and unknown RBAC subarg handling | unit | src/domain/deep-links.test.ts | ✅ | |
| TC-003 | Strict ESM TypeScript unit test files compliant with Biome rules | unit | src/domain/slack-status.test.ts | ✅ | |
| TC-004 | Hexagonal boundaries isolating pure domain modules with zero adapter or ambient clock imports | unit | src/architecture.test.ts | ✅ | |
| TC-005 | Canonical OAuth-safe query-parameter URLs on root path / | unit | src/domain/deep-links.test.ts | ✅ | |
| TC-006 | Slack mrkdwn blocks bounded under 3000 chars and metadata-only counts-only privacy redaction | unit | src/domain/slack-status.test.ts | ✅ | |
| TC-008 | Backward compatibility of existing Feature 056 Slack status and plan routing tests | unit | src/domain/slack-status.test.ts | ✅ | |
