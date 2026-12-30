# Data Model

Feature `058` requires zero SQLite schema migrations. It defines pure deep-link types and Slack formatter models in `src/domain/`. The portal client consumes Feature `057` HTTP Application Programming Interface (API) schemas directly. Blocked: none.

## SQLite Storage Reuse

Slack commands and App Home read existing project-scoped tables in `gwrk.db`. Feature `057` HTTP endpoints read those same tables.

| Table | Migration | Role in Feature 058 | Access |
|---|---|---|---|
| `projects` | `001`, `014` | Enrolled project metadata, slugs, and `notificationPolicy` | Read |
| `project_role_bindings` | `014` | Slack and HTTP principal authorization | Read |
| `plan_features` | `004`, `014` | Open-first Initiatives for Slack `plan features`, `status`, App Home, and Portal | Read |
| `plan_phases` | `004`, `014` | Ordered phases for `status <feature>` and Level 2 Initiative Detail | Read |
| `plan_edges` | `004`, `014` | Dependency edges for Build Plan waves | Read |
| `plan_proposals` | `004`, `014` | Pending Judgment proposal summaries | Read |
| `gate_results` | `005`, `014` | Latest `1:1` per-task Gate exit codes | Read |
| `runs` | `001`, `010`, `014` | Open PRs, recent runs, SQLite `runId` resolution for `/gwrk logs`, and Level 3 logs | Read |

## Pure Deep-Link Domain Types

Source: `src/domain/deep-links.ts` (re-exported via `src/domain/index.ts`).

### Validation Constants

| Constant | Pattern or Value | Purpose |
|---|---|---|
| `PORTAL_PROJECT_SLUG_PATTERN` | `/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/` | Validates safe project slugs and excludes `/` and `..` |
| `PORTAL_INITIATIVE_ID_PATTERN` | `/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/` | Validates Initiative slugs (`NNN-kebab-slug`) |
| `PORTAL_PHASE_ID_PATTERN` | `/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/` | Validates optional `phase` query parameter |
| `PORTAL_RUN_ID_PATTERN` | `/^[1-9][0-9]{0,15}$/` | Validates positive integer SQLite `runId` parameter |
| `LOOPBACK_HOSTS` | `localhost`, `127.0.0.1`, `[::1]`, `::1` | Permitted `http://` hosts for local development |

### Query Target Types

```typescript
export type PortalStageParam = "open" | "all";
export type PortalDecisionStatusParam = "Proposed" | "Decided";

export interface InitiativesLinkOptions {
  readonly stage?: PortalStageParam;
}

export interface InitiativeDetailLinkOptions {
  readonly phase?: string | null;
  readonly run?: string | number | null;
}

export interface DecisionsLinkOptions {
  readonly status?: PortalDecisionStatusParam | null;
}
```

## Pure Slack Formatter Domain Types

Source: `src/domain/slack-status.ts` (re-exported via `src/domain/index.ts`).

### Additive Schema and Option Extensions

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

export interface SlackFormatOptions {
  metadataOnly: boolean;
  maxBlockChars?: number;
  portalOrigin?: string;
  projectSlug?: string;
}

export interface SlackInitiativeSummaryItem {
  id: string;
  name: string;
  status: string;
  spTotal: number;
  shippedPhases: number;
  totalPhases: number;
}

export interface SlackPlanFeaturesInput {
  stage: "open" | "all";
  features: readonly SlackInitiativeSummaryItem[];
  lifecycleCounts: PlanLifecycleCounts;
}

export interface SlackFeaturePhaseItem {
  id: string;
  name: string;
  status: string;
  spEstimate: number;
}

export interface SlackFeatureRunItem {
  id?: number;
  phaseId: string | null;
  agentBackend: string | null;
  exitCode: number | null;
  durationS: number | null;
  gateResult: string | null;
  reviewVerdict: string | null;
}

export interface SlackFeatureStatusInput {
  resources: {
    cpuPercent: number;
    memPercent: number;
  };
  projectSlug?: string;
  feature: {
    id: string;
    name: string;
    status: string;
    spTotal: number;
  };
  phases: readonly SlackFeaturePhaseItem[];
  openPrs: readonly SlackOpenPrItem[];
  recentRuns: readonly SlackFeatureRunItem[];
  activeDispatch?: {
    phaseId: string;
    status: string;
  } | null;
  diskRunCount?: number;
  latestDiskRunFile?: string | null;
}
```

Additive optional fields on `SlackStatusSnapshot` preserve backward compatibility with all existing Feature `056` tests:

```typescript
export interface SlackStatusInitiativesPreview {
  openInitiatives: readonly SlackInitiativeSummaryItem[];
  recentShippedIds: readonly string[];
}
```

## Portal Client Router State and API Payloads

Source: inline browser script in `scripts/build-portal.py` (compiled into `src/server/routes/portal-html.ts`).

### Browser Route State

```typescript
type PortalWorkspaceTab =
  | "overview"
  | "initiatives"
  | "plan"
  | "decisions"
  | "signals";

interface PortalQueryRoute {
  kind: "portfolio" | "workspace" | "initiative";
  project: string | null;
  view: "portfolio" | PortalWorkspaceTab | null;
  stage: string;
  status: "all" | "Proposed" | "Decided";
  q: string;
  initiative: string | null;
  phase: string | null;
  run: string | null;
}
```

### Browser Session Storage Key

| Key | Storage | Lifetime | Sanitization Rule |
|---|---|---|---|
| `gwrk_post_auth_query` | `window.sessionStorage` | Written when unauthenticated on a query deep link; cleared on restore or invalid parse | Must start with `?` and contain only recognized validated route parameters |

### Consumed Feature 057 API Payloads

All authenticated portal views fetch Feature `057` endpoints with `credentials: "same-origin"` and expect the exact JSON shapes defined in `src/domain/plan-api.ts`:

| Portal Level and View | Endpoint | Response Schema |
|---|---|---|
| Level 0 Portfolio | `GET /api/projects` | `ProjectsResponseSchema` |
| Level 1 Overview | `GET /api/plan/features?project=<slug>&stage=open`, `GET /api/decisions?project=<slug>&status=Proposed`, `GET /api/runs?project=<slug>&limit=10` | `PlanFeaturesResponseSchema`, `DecisionsResponseSchema`, `RunsListResponseSchema` |
| Level 1 Initiatives | `GET /api/plan/features?project=<slug>&stage=<stage>&q=<q>` | `PlanFeaturesResponseSchema` |
| Level 1 Build Plan | `GET /api/plan/waves?project=<slug>`, `GET /api/plan/verify?project=<slug>` | `PlanWavesResponseSchema`, `PlanVerifyResponseSchema` |
| Level 1 Decisions | `GET /api/decisions?project=<slug>&status=<all\|Proposed\|Decided>` | `DecisionsResponseSchema` |
| Level 1 Signals | `GET /api/runs?project=<slug>` | `RunsListResponseSchema` |
| Level 2 Initiative Detail | `GET /api/plan/features/:featureId?project=<slug>` | `PlanFeatureDetailResponseSchema` |
| Level 3 Run Log Viewer | `GET /api/runs?project=<slug>&runId=<runId>` | `RunDetailResponseSchema` |
