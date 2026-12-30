# Gap Matrix: 059 Closed-Loop Stage Contracts (Phase 1)

Coverage matrix mapping Phase 1 requirements of `059-closed-loop-stage-contracts` to RED unit and integration test files.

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
