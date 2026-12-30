# Deep-Link Builder and Slack Integration Contracts

Define method signatures and privacy rules for pure deep-link builders and Slack handlers. Every domain module obeys `ADR-011` purity. Every URL obeys `ADR-014` OAuth-safe root query grammar. Blocked: none.

## Pure Deep-Link Builder Contract

Source: `src/domain/deep-links.ts` (Phase 1), re-exported from `src/domain/index.ts`.

```typescript
export function normalizePortalOrigin(
  origin?: string | null,
): string | null;

export function isValidPortalProjectSlug(slug: string): boolean;
export function isValidPortalInitiativeId(initiativeId: string): boolean;
export function isValidPortalPhaseId(phaseId: string): boolean;
export function isValidPortalRunId(runId: string | number): boolean;

export function buildPortfolioUrl(
  origin?: string | null,
): string | null;

export function buildProjectOverviewUrl(
  origin: string | null | undefined,
  projectSlug: string,
): string | null;

export function buildInitiativesUrl(
  origin: string | null | undefined,
  projectSlug: string,
  options?: { readonly stage?: "open" | "all" },
): string | null;

export function buildInitiativeDetailUrl(
  origin: string | null | undefined,
  projectSlug: string,
  initiativeId: string,
  options?: {
    readonly phase?: string | null;
    readonly run?: string | number | null;
  },
): string | null;

export function buildPlanUrl(
  origin: string | null | undefined,
  projectSlug: string,
): string | null;

export function buildDecisionsUrl(
  origin: string | null | undefined,
  projectSlug: string,
  options?: { readonly status?: "Proposed" | "Decided" | null },
): string | null;

export function buildSignalsUrl(
  origin: string | null | undefined,
  projectSlug: string,
): string | null;
```

Validation and output invariants:

1. `normalizePortalOrigin` rejects empty values and whitespace and control characters. It also rejects embedded userinfo and non-root paths. Query strings and fragments fail validation too. Remote `http://` hosts fail closed. Valid inputs are `https://<host>[:port]` and loopback `http://localhost[:port]` or `http://127.0.0.1[:port]` or `http://[::1][:port]`. It returns `url.origin` without a trailing slash or `null`.
2. `isValidPortalProjectSlug` requires `/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/` and rejects `".."` plus `"/"` and `"\\"`. Private repository slugs (`owner/repo`) always fail validation.
3. `isValidPortalInitiativeId` requires `/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/`.
4. `isValidPortalPhaseId` requires `/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/`.
5. `isValidPortalRunId` accepts positive integers or strings matching `/^[1-9][0-9]{0,15}$/`.
6. Every URL builder returns `<normalizedOrigin>/?<canonicalQuery>` or `null` when required inputs fail validation.
7. Invalid optional parameters (`phase` or `run` or `status`) are omitted cleanly without throwing.
8. Zero private repository slugs or bearer tokens or API keys appear in any returned URL.

| Builder | Canonical Output on Valid Inputs |
|---|---|
| `buildPortfolioUrl` | `<origin>/?view=portfolio` |
| `buildProjectOverviewUrl` | `<origin>/?project=<slug>&view=overview` |
| `buildInitiativesUrl` | `<origin>/?project=<slug>&view=initiatives&stage=<open\|all>` |
| `buildInitiativeDetailUrl` | `<origin>/?project=<slug>&initiative=<id>[&phase=<phase>][&run=<run>]` |
| `buildPlanUrl` | `<origin>/?project=<slug>&view=plan` |
| `buildDecisionsUrl` | `<origin>/?project=<slug>&view=decisions[&status=<Proposed\|Decided>]` |
| `buildSignalsUrl` | `<origin>/?project=<slug>&view=signals` |

## Slack Plan RBAC Extension

Source: `src/domain/slack-routing.ts` (Phase 1).

```typescript
export function requiredAccessForSlackCommand(
  subcommand: string,
  subarg?: string,
): CommandAccessLevel;
```

| `subcommand` | `subarg` | Returned Access Level | Minimum Role |
|---|---|---|---|
| `"plan"` | `"features"` | `"read"` | `viewer` |
| `"plan"` | `undefined`, `"status"`, `"next"`, `"waves"`, `"critical"`, `"verify"` | `"read"` | `viewer` |
| `"plan"` | `"sync"` | `"operate"` | `operator` |
| `"plan"` | any other value | `"maintain"` | `maintainer` |

## Pure Slack Formatter Contracts

Source: `src/domain/slack-status.ts` (Phase 1).

```typescript
export const SlackPlanSubcommandSchema = z.enum([
  "status",
  "features",
  "next",
  "waves",
  "critical",
  "verify",
  "sync",
]);

export function formatSlackPlanFeaturesBlocks(
  input: SlackPlanFeaturesInput,
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[];

export function formatSlackFeatureStatusBlocks(
  input: SlackFeatureStatusInput,
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[];

export function formatSlackStatusBlocks(
  snapshot: SlackStatusSnapshot,
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[];
```

Formatter invariants:

1. Every returned block satisfies `block.text.text.length < 3000` (clamped at `maxBlockChars ?? 2900`).
2. `formatSlackPlanFeaturesBlocks`:
   - Displays at most 10 Initiatives with an explicit `... and N more` remainder line.
   - Under `metadataOnly: true`, emits aggregate stage counts only. Zero Initiative IDs or titles or repo slugs appear.
   - Appends a Slack link to `buildInitiativesUrl(options.portalOrigin, options.projectSlug, { stage: input.stage })` when valid.
3. `formatSlackFeatureStatusBlocks`:
   - Opens `blocks[0].text.text` with `*System Resources:* CPU <cpu.toFixed(1)>%, MEM <mem.toFixed(1)>%`.
   - Shows Initiative ID and lifecycle stage plus total Story Points (SP). Caps phases at 6 with an explicit remainder count. Includes open Pull Request (PR) status and latest run verdict plus optional active dispatch status.
   - Under `metadataOnly: true`, omits Initiative titles and phase names plus PR URLs and branch names and raw errors. Links to `buildProjectOverviewUrl(options.portalOrigin, projectSlug)` instead of exposing a private Initiative slug.
   - Under `metadataOnly: false`, links to `buildInitiativeDetailUrl(options.portalOrigin, projectSlug, input.feature.id)`.
4. `formatSlackStatusBlocks`:
   - Preserves `blocks[0].text.text` prefix (`*System Resources:* CPU ..., MEM ...`) and exact four ontology sections in order.
   - Surfaces up to 5 open Initiatives in `Initiatives & Phases`. Falls back to the 3 most recently shipped IDs sorted descending when zero Initiatives are open.
   - Includes a `/gwrk status <id>` hint and a catalog link via `buildInitiativesUrl` (`stage=open` when open Initiatives exist, else `stage=all`).
   - Under `metadataOnly: true`, omits Initiative IDs and titles while keeping aggregate counts and the safe project-slug catalog link.

## Slack Commands and App Home Startup Wiring

Sources: `src/server/slack-commands.ts` plus `src/server/slack-home.ts` and `src/server/slack.ts` (Phase 2).

```typescript
// Additive field on CommandContext (src/server/slack-commands.ts)
export interface CommandContext {
  // Existing fields preserved unchanged.
  portalOrigin?: string;
}

export function buildSlackLogResponse(
  args: string[],
  projectRoot: string,
  options?: {
    exactFeature?: boolean;
    projectId?: string;
    projectSlug?: string;
    portalOrigin?: string;
    db?: Database.Database;
    metadataOnly?: boolean;
  },
): SlackBlockKit;

export async function buildHomeTab(
  status: SystemStatus,
  config: GwrkConfig,
  projectRoot: string,
  options?: {
    userId?: string;
    workspaceId?: string;
    registry?: ProjectRegistryPort;
    queueProjectId?: string | null;
    selectedProjectId?: string | null;
    db?: Database.Database;
    portalOrigin?: string;
  },
): Promise<HomeView>;
```

Server handler behavior:

1. `startSlackApp` (`src/server/slack.ts`) resolves `portalOrigin = deps.portalOrigin ?? deps.config.server.auth?.publicOrigin ?? process.env.GWRK_AUTH_PUBLIC_ORIGIN` and passes `portalOrigin` into slash command `baseContext` plus `db` and `portalOrigin` into `registerSlackHomeHandler`.
2. `/gwrk plan features [open|all]`:
   - Defaults stage to `"open"`. Rejects unknown stages with an ephemeral warning listing `open` or `all`.
   - Calls `hydratePlanStoreIfEmpty(projectId, checkout, context.db)`. Returns empty-plan guidance if still empty.
   - Orders open Initiatives by stage priority (`IN_PROGRESS` then `DEFINED` then `SPECIFIED` then `PLANNED`) and descending numeric ID.
   - When `stage === "open"` yields zero open Initiatives, emits an ephemeral summary with a `stage=all` catalog deep link.
   - Adds `features` to `/gwrk help` and unknown `/gwrk plan` subcommand warnings.
3. `/gwrk status <feature>`:
   - When a verified checkout exists, resolves `lookupFeatureId` via checkout-confined `resolveScopedSlackFeature` and refuses symlink escapes inside `specs/`.
   - Falls back to project-scoped `PlanStore` lookup only when no checkout exists. Never falls back past a refused symlink escape.
   - Calls `hydratePlanStoreIfEmpty(projectId, checkout, context.db)`. Reads `listOpenPrs(projectId, context.db)` filtered to `lookupFeatureId` and reads `listRuns(lookupFeatureId, projectId, context.db)`.
   - Renders `formatSlackFeatureStatusBlocks` when the feature exists in `PlanStore`.
   - Preserves legacy dispatch output (`*Feature <id>:* <status> (<phase>)`) and `No dispatch runs found.` when absent from `PlanStore`. Keeps run history plus disk run counts and appends a valid deep link.
4. `/gwrk adr list`:
   - Reads `.gwrk/decisions/index.md` strictly via `scopedFeaturePath(context.projectRoot, ".gwrk", "decisions", "index.md")`.
   - Parses standard `| ADR-NNN | Scope | Status | Constraint |` rows into a Proposed-first summary with `/gwrk adr decide <id>` guidance and a Decided count plus bounded list.
   - Appends `buildDecisionsUrl(portalOrigin, projectSlug, { status: hasProposed ? "Proposed" : undefined })` when valid.
   - When no standard table rows exist, returns bounded plain text plus the Decisions link so existing checkout-isolation fixtures pass unchanged.
   - Under `metadata-only`, emits Proposed and Decided counts plus the safe Decisions link only.
5. `/gwrk logs <feature>`:
   - Confines reads to `specs/<feature>/.gwrk/runs/*.json` via `scopedFeaturePath`.
   - Resolves the latest matching SQLite run ID via `listRuns(featureId, projectId, db)` when available and appends `buildInitiativeDetailUrl(portalOrigin, projectSlug, featureId, { run: latestRunId })`.
   - Under `metadata-only`, redacts filenames and feature details. Emits run verdict status and links to `buildSignalsUrl(portalOrigin, projectSlug)`.
6. `buildHomeTab` (`src/server/slack-home.ts`):
   - Instantiates `new PlanStore(activeProject.projectId, options?.db)`.
   - Orders open Initiatives by stage priority (`IN_PROGRESS` then `DEFINED` then `SPECIFIED` then `PLANNED`) and descending numeric ID. Caps output at 10 rows with a remainder line.
   - Falls back to the 3 most recently shipped Initiatives sorted descending when zero open Initiatives exist.
   - Under `activeProject.notificationPolicy === "metadata-only"`, emits aggregate lifecycle counts only.
   - Appends an `actions` block with URL button `Open Portal` when `normalizePortalOrigin(portalOrigin)` succeeds. Links to `buildProjectOverviewUrl(portalOrigin, activeProject.slug)` when an active project is selected, or `buildPortfolioUrl(portalOrigin)` otherwise.
