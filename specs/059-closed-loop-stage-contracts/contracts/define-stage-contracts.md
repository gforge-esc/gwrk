# Define Stage Contracts

Define method signatures and exit rules for `WorkflowRuntime` and `define tests` and `define tasks`. Pure domain logic stays in `src/domain/` under `ADR-011`. Blocked: none.

## Direct JSON Extraction Contract

Source: `src/plugins/workflow-runtime.ts` (Phase 1).

```typescript
export function extractJsonFromOutput(stdout: string): unknown;
```

Extraction order and invariants:

1. Step 0a keeps multi-line `--output-format stream-json` unwrapping for `structured_output` and terminal `result` strings.
2. Step 0b checks if `trimmed` starts with `{` and ends with `}` and parses via `JSON.parse` into a plain object:
   - When `envelope.type === "result"`, Step 0b keeps `structured_output` and recursive `extractJsonFromOutput(envelope.result)` unwrapping.
   - When `envelope.type !== "result"`, Step 0b returns `envelope` immediately. It skips Step 1 markdown fences and Step 2 brace counting.
3. Malformed JSON strings fall through cleanly to Step 1 and Step 2.
4. Direct JSON objects with embedded triple-backtick fences or unbalanced braces inside string values return cleanly in Step 0b. This reproduces and fixes Feature `058` Phase 2 run `#14601` and GitHub issue `#335`.

## Polyglot and Phase-Contract Test Generation Validation

Source: `src/domain/test-generation.ts` (Phase 1).

```typescript
export function validateTestGenerationIntents(
  intents: readonly ArtifactIntent[],
  featureId: string,
  testExtension: string,
  context?: TestGenerationValidationContext,
): string[];
```

Validation invariants:

1. Every intent must use `action === "WRITE_FILE"` with a unique relative POSIX `filePath` and non-empty `content`. Paths with `..` or `.` or backslashes or drive letters fail. Reserved directories `.git` and `.gwrk` and `.runs` and `node_modules` fail.
2. Non-matrix targets pass when `isPolyglotTestFile(target, testExtension)` returns `true`. Removing `!target.endsWith(testExtension)` lets `tests/portal/test_link_integrity.py` pass in a TypeScript repository while non-test source files still fail.
3. Every batch must include at least one test file and `specs/<featureId>/gap-matrix.md`.
4. `gap-matrix.md` must include all six `GAP_MATRIX_COLUMNS` plus non-empty `AC` values. Phase labels in the `Gate` column fail.
5. When `gap-matrix.md` includes a `Phase` column or `context?.requirePhaseContracts === true`:
   - Every non-empty `Phase` cell must normalize to a valid positive `phase-NN` value. Malformed values throw naming the row.
   - Each test file mapped to phase `N` must carry a `@phase N` or `@phase 0N` tag. Missing or mismatched tags throw naming the file and expected tag.
   - Each test file mapped to phase `N > 1` must carry a skip wrapper. Supported wrappers are `describe.skip` and `it.skip` and `test.skip` and `@pytest.mark.skip` and `@unittest.skip` and `#[ignore]` and `t.Skip`.
   - Each test file mapped to phase `N > 1` must not use static top-level relative imports targeting uncreated repository modules. Static imports targeting missing paths throw and instruct the producer to use dynamic `await import(...)`.
6. When `context` is omitted and `gap-matrix.md` omits the `Phase` column, legacy minimal callers keep passing.

## Prompt Contract for `gwrk-define-tests`

Source: `src/plugins/builtins/workflows/gwrk-define-tests/PROMPT.md` (Phase 1).

1. Requires a `@phase N` docblock tag on every generated phase test file matching `gap-matrix.md`.
2. Requires skip wrappers for phases after Phase 1 across TS and JS and Python and Rust and Go.
3. Requires dynamic `await import(...)` or language-equivalent deferred import for modules added in later phases.
4. Requires consistent `gap-matrix.md` requirement IDs (`FR-###` and `TR-###` and `US-###` and `TC-###`) plus canonical `Phase` values (`phase-01` and `phase-02`).
5. Omits hardcoded TypeScript harness tokens so `src/plugins/test-generation-contract.test.ts` harness-isolation checks stay green. Forbidden tokens are `pnpm` and `vitest` and `fastify` and `.test.ts` and `git add` and `git commit`.

## Profile-Driven Formatter Resolution and `stageDefineTests` Exit Gate

Sources: `src/domain/toolchain.ts` and `src/utils/toolchain-mapper.ts` and `src/engine/define-orchestrator.ts` (Phase 1).

```typescript
// src/domain/toolchain.ts (re-exported by src/utils/toolchain-mapper.ts)
export function getFormatCommand(
  profile: ProjectProfile,
  files: string[],
): string | null;
```

`stageDefineTests` exit-gate behavior:

1. Passes `fileExists` and `requirePhaseContracts: true` into `validateTestGenerationIntents`.
2. Collects generated test files after intent application and before `commitPaths`, excluding `gap-matrix.md`.
3. Runs `getFormatCommand(profile, testFiles)` non-interactively in `this.config.cwd` when non-null (`ADR-008`).
4. Runs `getLintCommand(profile, testFiles)` non-interactively in `this.config.cwd` when non-null to verify formatting and lint cleanliness.
5. Fails with exit code 1 when formatting or linting exits non-zero. Logs the failing command and files and refuses to commit.

## Pure Gap-Matrix Parsing, Task Resolution, and `testTargets` Derivation

Source: `src/domain/gap-matrix.ts` (Phase 2). Re-exported from `src/domain/index.ts`.

```typescript
export function normalizePhaseId(raw: string | null | undefined): string | null;

export function normalizeTestType(raw: string): GapMatrixTestType;

export function parseGapMatrixMarkdown(content: string): GapMatrixRow[];

export function extractRequirementIds(text: string): string[];

export function resolveGapMatrixRowTask(
  row: GapMatrixRow,
  phases: readonly GapMatrixPhaseRef[],
): string | null;

export function collectPhaseTestTargets(
  rows: readonly GapMatrixRow[],
  phases: readonly GapMatrixPhaseRef[],
): Map<string, string[]>;
```

Resolution order in `resolveGapMatrixRowTask`:

1. Explicit `row.gate`: returned immediately when non-null so the caller checks membership in `validTaskIds`.
2. Candidate scope: when `row.phase` matches a phase in `phases`, search that phase first before searching other phases.
3. Priority 1 (Requirement ID match): extract IDs matching `(?:FR|TR|US|TC)-\d+[a-z]?` from `row.ac` and `row.criterion`. Match against task `title` or `description` or owning phase `doneWhen`.
4. Priority 2 (Direct test file mention): match when task `title` or `description` names `row.testFile`.
5. Priority 3 (Derived source path and stem): derive source paths across `.test.*` and `.spec.*` and `_test.go` and `test_*.py` and `.rs`. Match the task primary file or normalized stem.
6. Priority 4 (Unambiguous phase fallback): when `row.phase` matches a phase whose `testTargets` include `row.testFile` or that holds one task, return that task ID.
7. Return `null` when no rule matches so the behavioral row counts as `unmapped`.

## Gate Generation, `testTargets` Sync, and Unmapped Failure Contract

Sources: `src/utils/gate-gen.ts` and `src/engine/define-orchestrator.ts` (Phase 2).

```typescript
// src/utils/gate-gen.ts
export function parseGapMatrix(gapMatrixPath: string): GapMatrixRow[];

export function syncPhaseTestTargetsFromGapMatrix(
  gapMatrixPath: string,
  phases: Phase[],
): boolean;

export function generateDeterministicGates(
  featureDir: string,
  gapMatrixPath: string,
  phases: Phase[],
  profile?: ProjectProfile,
): GateGenResult;

export function generateFilesystemGates(
  featureDir: string,
  phases: Phase[],
): GateGenResult;
```

Invariants:

1. `parseGapMatrix` reads `gapMatrixPath` and calls `parseGapMatrixMarkdown`. Preserves `GapMatrixHeaderError` on missing canonical columns and returns `[]` when absent.
2. `syncPhaseTestTargetsFromGapMatrix` merges `collectPhaseTestTargets(rows, phases)` into each `phase.testTargets` without duplicates in deterministic order. Returns `true` when any phase changed.
3. `generateDeterministicGates` assigns each row to one bucket:
   - `skipped`: `testType === "structural"` or `testExists === false` or `testFile === null`.
   - `unmapped`: behavioral row whose resolved task ID is `null` or missing from `validTaskIds`. Records invalid explicit IDs in `invalidGateIds` and formats `<ac> (<testFile>, phase=<phase>)` in `unmappedRows`.
   - `inline`: behavioral row whose valid task already has a substantive inline `task.gateScript`.
   - `preserved`: behavioral row whose existing `gates/T###-gate.sh` carries `# AUTHORED` without `# Generated from gap-matrix.md` (`AX-006`).
   - `generated`: behavioral row written to `gates/T###-gate.sh`.
4. `stagePlanToTasks` (`src/engine/define-orchestrator.ts`):
   - Syncs `phase.testTargets` via `syncPhaseTestTargetsFromGapMatrix` and persists via `saveTaskState` when `gap-matrix.md` exists.
   - Prints separate `generated` and `inline` and `preserved` and `unmapped` and `skipped` counts.
   - Exits 1 when `gateResult.unmapped > 0` and lists every unmapped behavioral row with corrective guidance.
