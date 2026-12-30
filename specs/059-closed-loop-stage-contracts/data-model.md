# Data Model

Feature `059` requires zero SQLite schema migrations. Pure validation and formatter and gap-matrix models live in `src/domain/`. `GateGenResult` gains explicit outcome counts and `ShipState` gains `ciStatus`. Post-CI telemetry reuses the existing SQLite `runs` and `history` tables plus Feature `057` `PostRunRequestSchema`. Blocked: none.

## SQLite Storage Reuse

Post-CI telemetry in `src/commands/ship.ts` writes to existing tables without schema changes or git commits.

| Table | Migration | Role in Feature 059 | Access |
|---|---|---|---|
| `runs` | `001`, `010`, `014` | Final ship status plus gate and review verdicts plus PR and usage fields via `finishRun` | Write |
| `history` | `001`, `014` | Final `ciStatus` and ship outcome in JSON `metadata` via `recordHistory` | Write |

## Pure Test-Generation Validation Types

Source: `src/domain/test-generation.ts` (Phase 1).

```typescript
export interface ArtifactIntent {
  action: string;
  filePath?: string;
  content?: string;
}

export interface TestGenerationValidationContext {
  /** Relative paths already present in the repository checkout. */
  existingFiles?: ReadonlySet<string>;
  /** Optional pure predicate alternative to existingFiles. */
  fileExists?: (relPath: string) => boolean;
  /** Enforce @phase N tags, Phase > 1 skip wrappers, and dynamic imports. */
  requirePhaseContracts?: boolean;
}
```

| Field or Rule | Constraint | Failure Outcome |
|---|---|---|
| `target` | Unique relative POSIX path with no traversal or reserved directories | Throws path-safety error |
| Polyglot test path | Accepted when `isPolyglotTestFile(target, testExtension)` is `true` | Rejects non-test source paths |
| `@phase N` tag | Matches positive phase number assigned to `target` in `gap-matrix.md` | Throws error naming file and expected `@phase N` |
| Phase > 1 skip wrapper | Contains TS or JS or Python or Rust or Go skip marker | Throws error naming file and required skip wrapper |
| Phase > 1 static import | Relative top-level static import must target an existing repo file | Throws error naming specifier and `await import(...)` fix |

## Pure Formatter Resolution Types

Source: `src/domain/toolchain.ts` (Phase 1). Re-exported by `src/utils/toolchain-mapper.ts`.

Uses existing `ProjectProfile` from `src/domain/types.ts` with zero breaking field changes.

```typescript
export type SupportedFormatterTool =
  | "biome"
  | "prettier"
  | "black"
  | "rustfmt"
  | "gofmt"
  | "ruff";
```

| Profile Signal | Returned Command (`getFormatCommand`) |
|---|---|
| `files.length === 0` | `null` |
| No formatter and `toolchain.test === "node-test"` without `toolchain.primary` | `null` |
| `formatter === "biome"` or TypeScript default | `pnpm biome format --write <files> --no-errors-on-unmatched` |
| `formatter === "prettier"` | `npx prettier --write <files>` |
| `formatter === "black"` | `black <files>` |
| `formatter === "rustfmt"` or Rust default | `rustfmt <files>` |
| `formatter === "gofmt"` or Go default | `gofmt -w <files>` |
| Python default with `primary === "ruff"` or unset | `ruff format <files>` |

## Pure Gap-Matrix Domain Types

Source: `src/domain/gap-matrix.ts` (Phase 2). Re-exported from `src/domain/index.ts`.

```typescript
export type GapMatrixTestType =
  | "unit"
  | "functional"
  | "integration"
  | "e2e"
  | "structural";

export interface GapMatrixRow {
  ac: string;
  criterion: string;
  testType: GapMatrixTestType;
  testFile: string | null;
  testExists: boolean;
  gate: string | null;
  phase: string | null;
}

export interface GapMatrixTaskRef {
  id: string;
  phaseId: string;
  title: string;
  description?: string;
}

export interface GapMatrixPhaseRef {
  id: string;
  tasks: readonly GapMatrixTaskRef[];
  doneWhen?: readonly string[];
  testTargets?: readonly string[];
}
```

### Phase Normalization Grammar

| Input Cell Value | Normalized `GapMatrixRow.phase` |
|---|---|
| `phase-01`, `phase-1`, `Phase 1`, `1` | `phase-01` |
| `phase-02`, `Phase 02`, `2` | `phase-02` |
| Empty, `-`, `—` | `null` |
| Non-numeric malformed text | Invalid and rejected in `validateTestGenerationIntents` |

## Gate Generation Result Model

Source: `src/utils/gate-gen.ts` (Phase 2).

```typescript
export interface GateGenResult {
  generated: number;
  inline: number;
  preserved: number;
  unmapped: number;
  unmappedRows: string[];
  skipped: number;
  invalidGateIds: string[];
}
```

| Counter | Counted Rows |
|---|---|
| `generated` | Behavioral rows written to `gates/T###-gate.sh` |
| `inline` | Behavioral rows satisfied by a substantive inline `task.gateScript` |
| `preserved` | Behavioral rows whose hand-authored `# AUTHORED` gate file stayed intact (`AX-006`) |
| `unmapped` | Behavioral rows resolving to no valid task ID in `tasks.json` |
| `unmappedRows` | Descriptors formatted as `<ac> (<testFile>, phase=<phase>)` |
| `skipped` | Non-behavioral `structural` rows or deferred `testExists === false` rows |
| `invalidGateIds` | Explicit `Gate` cell values matching no valid task ID |

## Ship Orchestrator State and Telemetry Models

Sources: `src/domain/ship-types.ts` (Phase 3) and `src/utils/manifest.ts` and `src/domain/plan-api.ts`.

```typescript
export type ShipCiStatus = "passed" | "skipped" | "failed";

// Additive optional field on ShipState (src/domain/ship-types.ts)
export interface ShipState {
  // Existing fields preserved unchanged.
  ciStatus?: ShipCiStatus;
}
```

### Pre-CI Manifest and Post-CI Telemetry Boundary

| Carrier | Location | Timing | Schema |
|---|---|---|---|
| Execution manifest | `specs/<feature>/.gwrk/runs/<ts>_ship_<phase>_<agent>.json` | Written and committed inside `stagePrCi` before the single `git push` | `ExecutionManifestSchema` (unchanged) |
| Local SQLite ledger | `~/.gwrk/gwrk.db` (`runs` and `history`) | Updated in `shipPhase` after `PR_CI` finishes | `finishRun` and `recordHistory` |
| Remote phone-home | `POST /api/runs` via `RemoteServerClient` | Sent best-effort after `PR_CI` finishes | `PostRunRequestSchema` (`.strict()`, unchanged) |

## Detached Worktree and Target-Branch Spec Models

Sources: `src/server/sandbox.ts` and `src/adapters/git/ship-policy.ts` and `src/commands/ship.ts` (Phase 4).

```typescript
export interface WorktreeRefOwnership {
  worktreePath: string;
  branchRef: string | null;
  detached: boolean;
}

export interface CheckoutShipPolicyInput {
  cwd: string;
  feature: string;
  trunkBranch?: string;
  branchPrefix?: string;
  baseRef?: string;
  preserveActiveBranch?: boolean;
  worktree?: boolean;
}
```

| Checkout State | `SandboxManager.createSandbox` Behavior | `stagePrCi` Push and Local Ref Behavior |
|---|---|---|
| Branch checked out in `projectRoot` | Runs `git worktree add --detach <workDir> <ship-branch>` | Pushes `HEAD:refs/heads/<ship-branch>` and skips local `git update-ref` |
| Branch checked out in another sandbox worktree | Throws Issue `#180` collision error naming that worktree path | Never reaches `stagePrCi` |
| Detached worktree with no owner on `refs/heads/<ship-branch>` | Runs `git worktree add --detach <workDir> <ship-branch>` | Pushes `HEAD:refs/heads/<ship-branch>` then updates local ref to `HEAD` |
| Attached worktree or regular branch checkout | Runs `git worktree add <workDir> <ship-branch>` or `-b` | Runs `git push -u origin <ship-branch>` |
