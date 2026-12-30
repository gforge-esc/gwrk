# Gap Matrix: 059 Closed-Loop Stage Contracts (Phases 1-5)

Coverage matrix mapping Phase 1 through Phase 5 requirements of `059-closed-loop-stage-contracts` to RED unit, integration, and offline end-to-end test files.

| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |
|---|---|---|---|---|---|---|
| FR-001 | Return complete direct JSON objects in Step 0b without fence or brace-count fallthrough while preserving result envelopes | unit | src/plugins/workflow-runtime.test.ts | yes | | phase-01 |
| FR-002 | Accept polyglot test files via isPolyglotTestFile without primary testExtension rejection while rejecting non-test sources and unsafe paths | unit | src/domain/test-generation.test.ts | yes | | phase-01 |
| FR-003 | Require @phase N tags, multi-language future-phase skip wrappers, dynamic imports, and canonical gap-matrix phases in gwrk-define-tests PROMPT.md without hardcoded TS harness tokens | unit | src/plugins/test-generation-contract.test.ts | yes | | phase-01 |
| FR-004 | Enforce @phase N tags, Phase > 1 skip wrappers, and rejection of static future-phase imports for uncreated modules in validateTestGenerationIntents | unit | src/domain/test-generation.test.ts | yes | | phase-01 |
| FR-004 | Wire file-existence and phase-contract enforcement in stageDefineTests before writing or committing artifacts | integration | src/engine/define-orchestrator.test.ts | yes | | phase-01 |
| FR-005 | Resolve pure profile formatter commands in getFormatCommand across Biome, Prettier, Black, Ruff, Rustfmt, Gofmt, and node-test opt-out | unit | src/domain/toolchain.test.ts | yes | | phase-01 |
| FR-005 | Run ProjectProfile formatter and lint exit gate in stageDefineTests and refuse commits on unformatted or lint-failing output | integration | src/engine/define-orchestrator.test.ts | yes | | phase-01 |
| FR-014 | Final ADR-011 purity and barrel export assertions for Feature 059 domain helpers (deferred to Phase 5; existing src/architecture.test.ts passes in Phase 1) | structural | src/architecture.test.ts | no | | phase-01 |
| US-001 | Direct JSON return in extractJsonFromOutput reproducing run #14601 and closing GitHub issue #335 | unit | src/plugins/workflow-runtime.test.ts | yes | | phase-01 |
| US-002 | Polyglot test file validation accepting Python, Go, and Rust tests under TypeScript primary suffix | unit | src/domain/test-generation.test.ts | yes | | phase-01 |
| US-003 | Producer exit gate for define tests prompt contract and harness isolation | unit | src/plugins/test-generation-contract.test.ts | yes | | phase-01 |
| US-003 | Producer exit gate rejecting missing phase tags, missing skip wrappers, and static future-phase imports | unit | src/domain/test-generation.test.ts | yes | | phase-01 |
| US-003 | Producer exit gate formatting generated tests via ProjectProfile and blocking unformatted or lint-failing commits | integration | src/engine/define-orchestrator.test.ts | yes | | phase-01 |
| TR-001 | Step 0b direct JSON extraction tests with fences, unbalanced braces, and result envelope preservation | unit | src/plugins/workflow-runtime.test.ts | yes | | phase-01 |
| TR-002 | Polyglot test acceptance and non-test source rejection unit tests in test-generation.test.ts | unit | src/domain/test-generation.test.ts | yes | | phase-01 |
| TR-003 | gwrk-define-tests PROMPT.md contract and harness isolation tests | unit | src/plugins/test-generation-contract.test.ts | yes | | phase-01 |
| TR-004 | Missing @phase N tag, Phase > 1 skip wrapper, and static future-phase import rejection tests | unit | src/domain/test-generation.test.ts | yes | | phase-01 |
| TR-005 | Pure getFormatCommand resolution tests across supported ProjectProfile toolchains | unit | src/domain/toolchain.test.ts | yes | | phase-01 |
| TR-005 | stageDefineTests formatter execution and unformatted or lint-failing commit rejection tests | integration | src/engine/define-orchestrator.test.ts | yes | | phase-01 |
| TR-012 | Architecture purity gate assertions for new Feature 059 domain modules (deferred to Phase 5; existing src/architecture.test.ts runs in Phase 1) | structural | src/architecture.test.ts | no | | phase-01 |
| FR-006 | Parse normalized Phase column and resolve empty Gate cells in strict priority order by phase and FR/TR/US/TC requirement IDs in src/domain/gap-matrix.ts | unit | src/domain/gap-matrix.test.ts | yes | | phase-02 |
| FR-006 | Resolve empty Gate cells in generateDeterministicGates by phase and requirement IDs while preserving # AUTHORED and inline gates | unit | src/utils/gate-gen.test.ts | yes | | phase-02 |
| FR-007 | Collect behavioral phase testTargets without duplicates in collectPhaseTestTargets and syncPhaseTestTargetsFromGapMatrix | unit | src/domain/gap-matrix.test.ts | yes | | phase-02 |
| FR-007 | Merge behavioral gap-matrix test files into phase.testTargets without duplicates and preserve plan targets when gap-matrix.md is absent | unit | src/utils/gate-gen.test.ts | yes | | phase-02 |
| FR-007 | Sync tasks.json phase testTargets directly from gap-matrix.md in stagePlanToTasks and persist via saveTaskState | integration | src/engine/define-orchestrator.test.ts | yes | | phase-02 |
| FR-008 | Report generated, inline, preserved, unmapped, and skipped counts separately in GateGenResult with unmappedRows descriptors | unit | src/utils/gate-gen.test.ts | yes | | phase-02 |
| FR-008 | Print separate gate counts in stagePlanToTasks and fail with exit code 1 listing every unmapped behavioral requirement ID and test file | integration | src/engine/define-orchestrator.test.ts | yes | | phase-02 |
| FR-014 | Re-export pure gap-matrix domain helpers from src/domain/index.ts without adapter or I/O imports | unit | src/domain/gap-matrix.test.ts | yes | | phase-02 |
| US-004 | Unified gap-matrix.md gate resolution by phase and requirement ID across pure domain and gate-gen modules | unit | src/utils/gate-gen.test.ts | yes | | phase-02 |
| US-004 | Synchronize tasks.json phase testTargets directly from gap-matrix.md in stagePlanToTasks | integration | src/engine/define-orchestrator.test.ts | yes | | phase-02 |
| US-005 | Explicit generated, inline, preserved, and unmapped gate counts in GateGenResult | unit | src/utils/gate-gen.test.ts | yes | | phase-02 |
| US-005 | Fail loudly with exit code 1 on any unmapped behavioral row in stagePlanToTasks | integration | src/engine/define-orchestrator.test.ts | yes | | phase-02 |
| TR-006 | Pure normalizePhaseId, parseGapMatrixMarkdown, extractRequirementIds, resolveGapMatrixRowTask, and collectPhaseTestTargets unit tests | unit | src/domain/gap-matrix.test.ts | yes | | phase-02 |
| TR-006 | parseGapMatrix Phase parsing and generateDeterministicGates phase plus requirement-ID resolution unit tests | unit | src/utils/gate-gen.test.ts | yes | | phase-02 |
| TR-007 | stagePlanToTasks tasks.json phase testTargets sync integration tests | integration | src/engine/define-orchestrator.test.ts | yes | | phase-02 |
| TR-008 | GateGenResult separate counts and legacy # AUTHORED preserved count unit tests | unit | src/utils/gate-gen.test.ts | yes | | phase-02 |
| TR-008 | stagePlanToTasks separate count output and unmapped behavioral row exit-1 integration tests | integration | src/engine/define-orchestrator.test.ts | yes | | phase-02 |
| TR-012 | Full ADR-011 architecture purity assertions for src/domain/gap-matrix.ts (deferred to Phase 5; barrel export tested in Phase 2 and existing src/architecture.test.ts runs in Phase 2) | structural | src/architecture.test.ts | no | | phase-02 |
| FR-009 | Write and commit pre-CI ExecutionManifest with local gate and review verdicts before a single git push and fail closed on manifest write error in stagePrCi | integration | src/engine/ship-orchestrator.pr-identity.test.ts | yes | | phase-03 |
| FR-009 | Remove post-CI writeManifest and record ship evidence git commit and push on passing and failing native ship runs | integration | src/commands/ship.remote.test.ts | yes | | phase-03 |
| FR-010 | Set and expose final ciStatus (passed, skipped, failed) from waitForChecks in ShipOrchestrator.getResult() | integration | src/engine/ship-orchestrator.pr-identity.test.ts | yes | | phase-03 |
| FR-010 | Record final status, verdicts, PR metadata, and ciStatus in SQLite runs and history and strict POST /api/runs telemetry with warning-only degradation | integration | src/commands/ship.remote.test.ts | yes | | phase-03 |
| US-006 | Single pre-CI push boundary in PR_CI committing execution manifest and exposing ciStatus | integration | src/engine/ship-orchestrator.pr-identity.test.ts | yes | | phase-03 |
| US-006 | Post-CI telemetry recorded in SQLite and POST /api/runs without post-CI record ship evidence commits | integration | src/commands/ship.remote.test.ts | yes | | phase-03 |
| TR-009 | Pre-CI manifest ordering, fail-closed manifest error, single push, and ciStatus integration tests in ship-orchestrator.pr-identity.test.ts | integration | src/engine/ship-orchestrator.pr-identity.test.ts | yes | | phase-03 |
| TR-009 | Zero post-CI evidence commit, SQLite verdicts and history metadata, strict PostRunRequestSchema, and degradation tests in ship.remote.test.ts | integration | src/commands/ship.remote.test.ts | yes | | phase-03 |
| FR-011 | Attach detached worktree via git worktree add --detach when branch is checked out in projectRoot (including realpathSync symlink match), preserve Issue #180 collision guard for stale sandboxes, fail without -b fallback on error, and clean up via destroySandbox | unit | src/server/sandbox.test.ts | yes | | phase-04 |
| FR-012 | Verify specs/<feature>/spec.md on refs/heads/<branchName> when worktree is true in resolveCheckoutShipPolicy while enforcing branch ancestry and non-worktree checks | integration | src/adapters/git/ship-policy.test.ts | yes | | phase-04 |
| FR-012 | Read specs/<feature>/spec.md and TaskStateSchema-validated tasks.json from target branch ref or --base-ref (with numeric prefix lookup) in gwrk ship --worktree while preserving ADR-004 output and error navigation | integration | src/commands/ship.test.ts | yes | | phase-04 |
| FR-012 | Support detached HEAD in stageBranchSetup (skip checkout, ensurePushable against HEAD, fast-forward or diverge fail-fast), crash-recovery resumption, HEAD:refs/heads/<branch> push, and conditional git update-ref in stagePrCi | integration | src/engine/ship-orchestrator.test.ts | yes | | phase-04 |
| US-007 | Detached worktree creation for main-checkout branch while preserving stale-sandbox collision error | unit | src/server/sandbox.test.ts | yes | | phase-04 |
| US-007 | Target-branch spec lookup in --worktree mode when operator stays on develop without specs/<feature>/ in cwd | integration | src/commands/ship.test.ts | yes | | phase-04 |
| US-007 | Detached worktree BRANCH_SETUP and HEAD:refs/heads/<branch> push with conditional local branch ref update | integration | src/engine/ship-orchestrator.test.ts | yes | | phase-04 |
| TR-010 | Detached worktree add --detach, macOS realpathSync matching, Issue #180 guard, error handling, and destroySandbox cleanup unit tests in sandbox.test.ts | unit | src/server/sandbox.test.ts | yes | | phase-04 |
| TR-010 | resolveCheckoutShipPolicy worktree target-branch spec lookup and ancestry integration tests in ship-policy.test.ts | integration | src/adapters/git/ship-policy.test.ts | yes | | phase-04 |
| TR-010 | gwrk ship --worktree target-branch spec and tasks.json lookup, prefix resolution, JSON contract, and error navigation tests in ship.test.ts | integration | src/commands/ship.test.ts | yes | | phase-04 |
| TR-010 | ShipOrchestrator detached HEAD stageBranchSetup, crash recovery, HEAD:refs/heads/<branch> push, and conditional git update-ref tests in ship-orchestrator.test.ts | integration | src/engine/ship-orchestrator.test.ts | yes | | phase-04 |
| FR-013 | Offline end-to-end pipeline handoff contract test exercising direct JSON extraction, define tests formatting and validation, define tasks gate resolution and testTargets sync, baseline pass, ACTIVATE_TESTS RED liveness, and single-push PR_CI with pre-CI manifest | e2e | src/engine/pipeline-handoff.test.ts | yes | | phase-05 |
| FR-014 | Enforce ADR-011 inward-only domain purity, negative effect probes, domain barrel re-exports, and ADR corpus index sync for Feature 059 modules | unit | src/architecture.test.ts | yes | | phase-05 |
| US-008 | Offline pipeline handoff contract proving the closed loop from define tests through single-push PR_CI in a temporary git repository | e2e | src/engine/pipeline-handoff.test.ts | yes | | phase-05 |
| US-008 | Full architecture purity and ADR index verification for Feature 059 domain helpers | unit | src/architecture.test.ts | yes | | phase-05 |
| TR-011 | Offline pipeline-handoff.test.ts contract test covering happy path and fail-closed negative paths across define tests, define tasks, ACTIVATE_TESTS, and PR_CI | e2e | src/engine/pipeline-handoff.test.ts | yes | | phase-05 |
| TR-012 | ADR-011 purity, barrel export, and decision-index assertions for gap-matrix.ts, test-generation.ts, and toolchain.ts in src/architecture.test.ts | unit | src/architecture.test.ts | yes | | phase-05 |
