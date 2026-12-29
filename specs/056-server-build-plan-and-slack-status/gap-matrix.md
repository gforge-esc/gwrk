# Gap Matrix: 056 Server Build Plan Auto-Sync, Ontology-Aligned Status, and Slack Plan Command

Coverage matrix mapping Phases 1 through 4 requirements of `056-server-build-plan-and-slack-status` to RED unit and integration test files.

| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|---|---|---|---|---|---|
| FR-001 | GitHub trunk push webhook HMAC verification, scoped gitEnv trunk sync, PlanStore.initFromSpecs, ignore paths, and issues non-write | integration | src/server/github.push-sync.test.ts | ✅ | |
| FR-002 | Automatic PlanStore hydration on gwrk project enroll when specs/ exists and clean skip when absent | integration | src/commands/project-enroll.test.ts | ✅ | |
| FR-003 | DurableHarvestService invokes HarvestExecutionPort.syncPlanFromTrunk after merged harvest, skips closed_unmerged/gate_failed, and swallows sync errors | unit | src/application/harvest/harvest-service.plan-sync.test.ts | ✅ | |
| FR-003 | HarvestExecutionAdapter.syncPlanFromTrunk fast-forwards verified trunk with scoped gitEnv and populates PlanStore | integration | src/adapters/harvest/harvest-execution.test.ts | ✅ | |
| FR-004 | Shared hydratePlanStoreIfEmpty helper hydrates empty PlanStore once without clobbering populated rows | integration | src/server/plan-sync.test.ts | ✅ | |
| FR-004 | Lazy PlanStore hydration on GET /api/status reads | integration | src/server/routes/status.plan.test.ts | ✅ | |
| FR-004 | Lazy PlanStore hydration on Slack /gwrk status and /gwrk plan reads | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| FR-005 | Enriched GET /api/status plan summary, operations status, harvestCursor, cycle fallback, and legacy SystemStatus compatibility | integration | src/server/routes/status.plan.test.ts | ✅ | |
| FR-005 | Project-scoped listOpenPrs query deduplicating open phase PRs and excluding merged or closed latest runs | integration | src/db/runs.open-prs.test.ts | ✅ | |
| FR-006 | Non-fatal verifiedCheckoutRoot resolution on bare Slack /gwrk status without failing when checkout is unavailable | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| FR-007 | Pure 4-section ontology-ordered Slack status formatter with backward-compatible prefix, top-5 ready cap, and strict <3000 char block bounds | unit | src/domain/slack-status.test.ts | ✅ | |
| FR-007 | Slack /gwrk status handler rendering 4 ontology-ordered sections under 3000 chars without unbounded SHIPPED dumps | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| FR-008 | Pure metadata-only redaction stripping all identifying canaries across status and all plan formatters | unit | src/domain/slack-status.test.ts | ✅ | |
| FR-008 | End-to-end metadata-only redaction across Slack /gwrk status and all /gwrk plan subcommands | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| FR-009 | Pure /gwrk plan subcommand formatters (status, next, waves, critical, verify, sync) strictly bounded under 3000 chars | unit | src/domain/slack-status.test.ts | ✅ | |
| FR-009 | Slack /gwrk plan read subcommands (default status, next, waves, critical, verify), empty graph, unknown subcommand, and cycle handling | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| FR-010 | Slack RBAC classification in requiredAccessForSlackCommand for /gwrk plan read, sync operate, and unknown fail-closed maintain | unit | src/domain/slack-routing.plan.test.ts | ✅ | |
| FR-011 | Slack /gwrk plan sync handler enforcing operate role and reporting added, pruned, reconciled, and phasesInserted counts | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| FR-012 | Slack /gwrk help text documenting /gwrk plan and its subcommands | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| FR-013 | Hexagonal domain purity for src/domain/slack-status.ts, domain barrel exports, HarvestExecutionPort.syncPlanFromTrunk, and application harvest boundaries | unit | src/architecture.plan-sync.test.ts | ✅ | |
| FR-013 | Server bootstrap wiring of sharedDb into statusRoutes and db plus operationsStore into startSlackApp | integration | src/server/index.plan-wiring.test.ts | ✅ | |
| FR-013 | Slack app startup forwarding db and operationsStore into slash command execution | integration | src/server/slack.plan-wiring.test.ts | ✅ | |
| US-001 | Trunk push webhook auto-syncs server Build Plan with HMAC verification | integration | src/server/github.push-sync.test.ts | ✅ | |
| US-002 | Automatic Build Plan hydration on project enroll, durable harvest, and lazy status/plan reads | integration | src/commands/project-enroll.test.ts | ✅ | |
| US-003 | Enriched HTTP status payload with plan summary and durable operations state | integration | src/server/routes/status.plan.test.ts | ✅ | |
| US-004 | Ontology-aligned Slack status without unbounded blocks or fatal missing-checkout errors | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| US-005 | Metadata-only privacy redaction across Slack status and all plan subcommands | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| US-006 | Slack plan inspection commands for mobile operators bounded under 3000 chars | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| US-007 | Slack plan sync command, role permissions, and help documentation | unit | src/domain/slack-routing.plan.test.ts | ✅ | |
| US-008 | Hexagonal boundaries, server wiring, and cross-project PlanStore isolation | unit | src/architecture.plan-sync.test.ts | ✅ | |
| TR-001 | githubWebhookPlugin trunk push sync, ignore paths, HMAC 401 rejection, and issues non-write | integration | src/server/github.push-sync.test.ts | ✅ | |
| TR-002 | enrollLocalRepository automatic PlanStore hydration and clean skip without specs/ | integration | src/commands/project-enroll.test.ts | ✅ | |
| TR-003 | Durable harvest post-merge syncPlanFromTrunk unit and adapter integration tests | unit | src/application/harvest/harvest-service.plan-sync.test.ts | ✅ | |
| TR-004 | Lazy PlanStore hydration on HTTP /api/status and Slack /gwrk status and /gwrk plan reads | integration | src/server/plan-sync.test.ts | ✅ | |
| TR-005 | Enriched GET /api/status plan summary, operations state, harvestCursor, and legacy fields | integration | src/server/routes/status.plan.test.ts | ✅ | |
| TR-006 | Non-fatal verifiedCheckoutRoot resolution for bare Slack /gwrk status | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| TR-007 | Four ontology-ordered Slack status sections with legacy prefix, top-5 ready cap, and <3000 char cap | unit | src/domain/slack-status.test.ts | ✅ | |
| TR-008 | Zero-canary metadata-only redaction across /gwrk status and all /gwrk plan subcommands | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| TR-009 | Slack /gwrk plan subcommands, error states, sync RBAC, and /gwrk help documentation | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| TR-010 | requiredAccessForSlackCommand plan RBAC classification unit tests | unit | src/domain/slack-routing.plan.test.ts | ✅ | |
| TR-011 | Cross-project PlanStore isolation for two enrolled projects sharing 001-shared across webhook, HTTP status, and Slack | integration | src/server/github.push-sync.test.ts | ✅ | |
| TR-012 | Architecture boundary gates and server/Slack sharedDb and operationsStore wiring | unit | src/architecture.plan-sync.test.ts | ✅ | |
| TC-001 | Offline deterministic local git fixtures and isolated SQLite databases across all suites | integration | src/server/github.push-sync.test.ts | ✅ | |
| TC-002 | Fail-closed HMAC, HTTP auth, and Slack RBAC denials with zero DB writes | integration | src/server/routes/status.plan.test.ts | ✅ | |
| TC-003 | Strict TypeScript and Biome-compliant test files | unit | src/domain/slack-status.test.ts | ✅ | |
| TC-004 | Hexagonal boundaries isolating pure domain formatters, type-only ports, and application harvest | unit | src/architecture.plan-sync.test.ts | ✅ | |
| TC-005 | Strict project-scoped SQLite isolation with zero cross-project leakage | integration | src/server/slack-commands.plan-status.test.ts | ✅ | |
| TC-006 | Slack mrkdwn blocks strictly under 3000 chars and metadata-only counts-only output | unit | src/domain/slack-status.test.ts | ✅ | |
| TC-007 | External issues webhook events never create PlanStore Commitments | integration | src/server/github.push-sync.test.ts | ✅ | |
| TC-008 | Backward compatibility of legacy SystemStatus fields and Slack status blocks[0] prefix | integration | src/server/routes/status.plan.test.ts | ✅ | |
