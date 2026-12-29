# Slack Routing, Status, and Plan Command Contracts

Define RBAC classification, pure domain block formatting, mobile character limits, privacy redaction, and Slack slash-command handlers for `/gwrk status`, `/gwrk plan`, and `/gwrk help`. Blocked: none.

## Slack RBAC Extension

Source: `src/domain/slack-routing.ts` (Phase 1)

```typescript
export function requiredAccessForSlackCommand(
  subcommand: string,
  subarg?: string,
): CommandAccessLevel;
```

| `subcommand` | `subarg` | Returned Access Level | Minimum Role |
|---|---|---|---|
| `"plan"` | `undefined` | `"read"` | `viewer` |
| `"plan"` | `"status"`, `"next"`, `"waves"`, `"critical"`, `"verify"` | `"read"` | `viewer` |
| `"plan"` | `"sync"` | `"operate"` | `operator` |
| `"plan"` | any other value | `"maintain"` | `maintainer` |

## Pure Slack Status and Plan Formatters

Source: `src/domain/slack-status.ts` (Phase 1)

```typescript
export function clampMrkdwnLines(
  header: string,
  lines: readonly string[],
  maxChars?: number,
): string;

export function formatSlackStatusBlocks(
  snapshot: SlackStatusSnapshot,
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[];

export function formatSlackPlanStatusBlocks(
  summary: PlanStatusSummary,
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[];

export function formatSlackPlanNextBlocks(
  readyQueue: readonly PlanPhaseSummary[],
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[];

export function formatSlackPlanWavesBlocks(
  waves: ReadonlyArray<readonly PlanPhaseSummary[]>,
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[];

export function formatSlackPlanCriticalBlocks(
  input: {
    path: readonly PlanPhaseSummary[];
    warnings: readonly string[];
  },
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[];

export function formatSlackPlanVerifyBlocks(
  input: {
    checkoutVerified: boolean;
    drift: readonly SlackDriftItem[];
    statusInversions: readonly PlanStatusInversion[];
  },
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[];

export function formatSlackPlanSyncBlocks(
  sync: PlanSyncCounts,
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[];
```

Invariants enforced by every formatter:
1. Every returned `SlackMrkdwnSectionBlock` satisfies `block.text.text.length < 3000` (using `maxBlockChars ?? 2900` with deterministic remainder truncation such as `... and N more`).
2. `formatSlackStatusBlocks` returns four blocks in exact ontology order:
   - Block 0 (System Resources and Project): opens with `*System Resources:* CPU <cpu.toFixed(1)>%, MEM <mem.toFixed(1)>%`, followed by project slug, and repo slug plus short trunk SHA when `metadataOnly` is false and available.
   - Block 1 (Judgment): open phase PRs awaiting merge, pending `plan_proposals`, and unresolved harvest gate failures.
   - Block 2 (Initiatives and Phases): compact lifecycle rollup (`SHIPPED`, `IN_PROGRESS`, `DEFINED`, `SPECIFIED`, `PLANNED`), active `IN_PROGRESS` phases, at most 5 ready phases from `readyQueue`, status inversions, and drift count. Never dumps all `SHIPPED` features.
   - Block 3 (Agent and Signals): active and queued dispatches, pause state, last harvest timestamp, last poll timestamp, and pending plus uncertain outbox counts.
3. When `options.metadataOnly` is true, zero feature IDs, feature names, phase IDs, phase titles, PR numbers, PR titles, PR URLs, branch names, commit SHAs, repo slugs, or proposal `detail` strings appear in any returned block.

## Slack Command Context and Handlers

Sources: `src/server/slack.ts` and `src/server/slack-commands.ts` (Phase 4)

```typescript
// Additive optional fields on CommandContext (src/server/slack-commands.ts)
export interface CommandContext {
  // Existing fields preserved unchanged.
  db?: Database.Database;
  operationsStore?: Pick<OperationsStorePort, "getOperationsStatus"> &
    Partial<Pick<OperationsStorePort, "getHarvestCursor">>;
}
```

Handler behavior:
1. `handleSlashCommand` keeps `status` and `plan` out of `checkoutCommands` and resolves `checkout = resolveSlackCheckout(decision.project)` non-fatally for both commands, passing it as `projectContext.verifiedCheckoutRoot`.
2. Bare `/gwrk status` (no feature argument) collects plan summary (with lazy hydration via `hydratePlanStoreIfEmpty`), open PRs via `listOpenPrs(projectId, context.db)`, queue state, and `operationsStore` signals, then returns `response_type: "ephemeral"` formatted by `formatSlackStatusBlocks`.
3. `/gwrk status <featureId>` retains existing feature-scoped lookup and checkout confinement.
4. `/gwrk plan [subarg]` defaults bare `/gwrk plan` to `status` and returns `response_type: "ephemeral"`:
   - Unknown `subarg`: warning listing `status`, `next`, `waves`, `critical`, `verify`, `sync`.
   - `sync`: requires `verifiedCheckoutRoot` (else `:warning: The project checkout is unavailable.`) and `scopedSpecsDirectory(verifiedCheckoutRoot)`, executes `PlanStore.initFromSpecs`, and formats with `formatSlackPlanSyncBlocks`.
   - `status`, `next`, `waves`, `critical`, `verify`: runs `hydratePlanStoreIfEmpty`. When store remains empty, returns ephemeral guidance pointing to `/gwrk plan sync` or `gwrk plan init`. Catches `PlanSolver` cycle errors cleanly. On `verify` without a verified checkout, emits a checkout warning while still reporting DB status inversions when non-empty.
5. `/gwrk help` includes `` `/gwrk plan [status|next|waves|critical|verify|sync]` `` under `*Observe*`.
