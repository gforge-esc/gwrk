# Notification Privacy and Remote Client Contracts

Define method signatures for `metadata-only` redaction and `RemoteServerClient`. Also define `ShipBridge` and CLI phone-home commands. Blocked: none.

## Pure Notification Policy Helper

Source: `src/domain/slack-delivery.ts` in Phase 1, re-exported from `src/domain/index.ts`. Existing `applyNotificationPolicy` in `src/domain/project-registry.ts` stays unchanged.

```typescript
export interface NotifyRedactionInput {
  type:
    | "phase_start"
    | "phase_complete"
    | "phase_fail"
    | "ci_result"
    | "review_ready"
    | "done_done"
    | "define_spec_ready"
    | "define_plan_ready"
    | "pulse";
  projectId?: string;
  feature: string;
  phase?: string;
  prUrl?: string;
  prNumber?: number;
  gateResults?: string;
  error?: string;
  branch?: string;
  repoSlug?: string;
  backend?: string;
  opsOnly?: boolean;
  specPath?: string;
  planPath?: string;
  phaseCount?: number;
  pulseReport?: {
    generatedAt: string;
    repositories: ReadonlyArray<{
      repoName?: string;
      mainLoc?: number;
      draftLoc?: number;
    }>;
    specProgress?: {
      totalSpecs: number;
      totalPlans: number;
    };
  };
  compressionReport?: {
    compression?: {
      pointCompression: number;
      totalCompression: number;
    };
    actuals?: {
      activeCodingMinutes: number;
      deliveryWindowHours: number;
      dormancyDays: number;
    };
  };
}

export interface MetadataOnlyNotifySummary {
  readonly type: NotifyRedactionInput["type"];
  readonly statusLabel: string;
  readonly projectSlug?: string;
  readonly counts: Readonly<Record<string, number>>;
  readonly safeLinks: readonly string[];
  readonly text: string;
}

export type SanitizeNotifyPayloadResult =
  | {
      readonly redacted: false;
      readonly payload: NotifyRedactionInput;
    }
  | {
      readonly redacted: true;
      readonly summary: MetadataOnlyNotifySummary;
      readonly sanitizedPayload: Record<string, unknown>;
    };

export function sanitizeNotifyPayloadForPolicy(
  policy: EnrolledProject["notificationPolicy"],
  payload: NotifyRedactionInput,
  options?: {
    readonly projectSlug?: string;
    readonly safePortalOrigin?: string;
    readonly safePortalUrl?: string;
  },
): SanitizeNotifyPayloadResult;
```

Behavior contract:

1. When `policy !== "metadata-only"`, return `{ redacted: false, payload }` untouched.
2. When `policy === "metadata-only"`, strip `error` and `gateResults` and `branch`. Strip `repoSlug` and `specPath` and `planPath`. Strip private `prUrl` values unless they match `options.safePortalOrigin`. Strip per-repo entries from `pulseReport` and private text from `compressionReport`.
3. Preserve `type` and fixed lifecycle `statusLabel` plus `options.projectSlug`. Preserve aggregate numeric `counts` such as `phaseCount` and `repositoryCount` plus `totalSpecs` and `totalPlans` and compression ratios. Preserve safe hosted portal links when provided.
4. `POST /api/notify` in `src/server/routes/notify.ts` (Phase 3) calls `sanitizeNotifyPayloadForPolicy` right after `evaluateHttpProjectAccess`. When `redacted` is `true`, it builds a metadata-only `SlackMessage` from `result.summary` instead of raw `MessageBuilder` inputs. It also passes `result.sanitizedPayload` into the `notifySlack` event envelope so away-queue payloads stay clean.

## Shared Outbound HTTPS Client

Source is `src/adapters/http/remote-client.ts` in Phase 4. Composition helper is `src/adapters/http/index.ts` in Phase 5.

Hexagonal import rule (`ADR-011` and `FR-012`) limits `src/adapters/http/remote-client.ts` to `src/domain/*` and `src/ports/auth-port.js` plus standard Web `fetch` and `AbortController`. It never imports `src/server/*` or `src/db/*` or `src/utils/*` or `node:fs`.

```typescript
export type RemoteClientErrorCode =
  | "HTTPS_REQUIRED"
  | "ORIGIN_MISMATCH"
  | "PROFILE_INVALID"
  | "REDIRECT_DENIED"
  | "TIMEOUT"
  | "HTTP_ERROR"
  | "INVALID_RESPONSE"
  | "NETWORK_ERROR";

export class RemoteClientError extends Error {
  readonly code: RemoteClientErrorCode;
  readonly statusCode?: number;
  readonly safeUrl: string;
}

export interface RemoteServerConfig {
  readonly serverUrl: string;
  readonly credentialFile?: string;
  readonly credentialOrigin?: string;
  readonly projectSelector?: string;
}

export interface ResolveRemoteServerConfigInput {
  readonly flags?: {
    readonly serverUrl?: string;
    readonly credentialFile?: string;
    readonly credentialOrigin?: string;
    readonly project?: string;
  };
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly config?: {
    readonly server?: {
      readonly remoteUrl?: string;
      readonly credentialFile?: string;
      readonly credentialOrigin?: string;
    };
  };
}

export function resolveRemoteServerConfig(
  input: ResolveRemoteServerConfigInput,
): RemoteServerConfig | null;

export interface RemoteServerClientOptions {
  readonly baseUrl: string;
  readonly credentials?: HttpClientCredentialPort;
  readonly boundOrigin?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export class RemoteServerClient {
  constructor(options: RemoteServerClientOptions);
  getProjects(): Promise<ProjectsResponse>;
  getPlanFeatures(params?: {
    project?: string;
    stage?: PlanStageFilter;
    q?: string;
  }): Promise<PlanFeaturesResponse>;
  getPlanFeatureDetail(
    featureId: string,
    params?: { project?: string },
  ): Promise<PlanFeatureDetailResponse>;
  getPlanWaves(params?: {
    project?: string;
    all?: boolean;
  }): Promise<PlanWavesResponse>;
  getPlanCritical(params?: {
    project?: string;
  }): Promise<PlanCriticalResponse>;
  getPlanVerify(params?: {
    project?: string;
  }): Promise<PlanVerifyResponse>;
  syncPlan(params?: { project?: string }): Promise<PlanSyncResponse>;
  getDecisions(params?: {
    project?: string;
    status?: DecisionStatusFilter;
  }): Promise<DecisionsResponse>;
  listRuns(params?: {
    project?: string;
    feature?: string;
    limit?: number;
  }): Promise<RunsListResponse>;
  getRunDetail(
    runId: number,
    params?: { project?: string },
  ): Promise<RunDetailResponse>;
  reportRun(body: PostRunRequest): Promise<PostRunResponse>;
  notify(body: NotifyRedactionInput): Promise<{ ok: true }>;
}
```

Composition helper in `src/adapters/http/index.ts`:

```typescript
export function createConfiguredRemoteClient(
  input: ResolveRemoteServerConfigInput & {
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
  },
): { config: RemoteServerConfig; client: RemoteServerClient } | null;
```

Security and transport invariants:

1. Validate every outbound URL with `evaluateOutboundCredentialTarget` and resolve auth via `credentials.resolveBearerForUrl`. Reject `HTTPS_REQUIRED` or `ORIGIN_MISMATCH` or `PROFILE_INVALID` before any `fetch` call.
2. Call `fetchImpl` with `redirect: "error"` and `signal: controller.signal`. Map redirect errors to `RemoteClientError("REDIRECT_DENIED")`.
3. Clamp `timeoutMs` within `1000..10000` ms using `DEFAULT_HOSTED_SECURITY_POLICY.remoteCliTimeoutSeconds` (`ADR-008`). Map abort to `RemoteClientError("TIMEOUT")`.
4. Sanitize every error message with `redactAuthText` and every diagnostic URL with `redactAuthUrl`.
5. Validate every JSON response against its `src/domain/plan-api.ts` Zod schema. Throw `RemoteClientError("INVALID_RESPONSE")` on schema mismatch.
6. `resolveRemoteServerConfig` checks `flags` first and then `env` (`GWRK_SERVER_URL` and `GWRK_CREDENTIAL_FILE` and `GWRK_CREDENTIAL_ORIGIN`) and then `config.server`. Return `null` when no URL is configured.

## `ShipBridge` Phone-Home Contract

Source: `src/server/ship-bridge.ts` in Phase 4.

```typescript
export interface ShipBridgeOptions {
  readonly remoteClient?: Pick<RemoteServerClient, "reportRun" | "notify">;
  readonly projectId?: string;
  readonly deviceId?: string;
  readonly hostname?: string;
}

export class ShipBridge {
  constructor(
    orchestrator: ShipOrchestrator,
    cwd: string,
    options?: ShipBridgeOptions,
  );
  flush(): Promise<void>;
}
```

Behavior contract:

1. When `options?.remoteClient` is absent, keep existing local `notifySlack` behavior unchanged.
2. When `options?.remoteClient` is present, never call `notifySlack` directly:
   - `ship:start`: call `remoteClient.reportRun` with `status: "running"` and save `remoteRunId`.
   - `ship:complete`: call `remoteClient.reportRun` with `remoteRunId` and `status: "completed"` plus `exitCode: 0` and PR fields and usage telemetry. Then call `remoteClient.notify` with `type: "review_ready"`.
   - `ship:failed` and `ship:blocked`: call `remoteClient.reportRun` with `status: "failed"` and `exitCode: 1`. Then call `remoteClient.notify` with `type: "phase_fail"`.
   - `define:spec:ready`: call `remoteClient.notify` with `type: "define_spec_ready"`.
   - `define:plan:ready`: call `remoteClient.notify` with `type: "define_plan_ready"`.
3. Track every remote promise for `flush()`. Catch errors and log redacted warnings via `warnCli(redactAuthText(...))` without interrupting `ShipOrchestrator`.

## CLI Phone-Home Contracts

Sources: `src/commands/plan.ts` and `src/commands/ship.ts` in Phase 5.

| Command | Remote Mode | Local Fallback | Failure Rule |
|---|---|---|---|
| `gwrk plan status` | `client.getPlanFeatures` | `PlanStore.getPlanStatus` | Exit `1` with redacted hint |
| `gwrk plan next` | `client.getPlanWaves({ all: false })` | `PlanSolver.getReadyQueue` | Exit `1` with redacted hint |
| `gwrk plan waves` | `client.getPlanWaves({ all })` | `PlanSolver` waves | Exit `1` with redacted hint |
| `gwrk plan critical` | `client.getPlanCritical` | `PlanSolver.getCriticalPath` | Exit `1` with redacted hint |
| `gwrk plan verify` | `client.getPlanVerify` | `DriftDetector.verify` | Exit `1` with redacted hint |
| `gwrk plan sync` | `client.syncPlan` | `PlanStore.initFromSpecs` | Exit `1` with redacted hint |
| `gwrk ship` | `ShipBridge` + `client.reportRun` | Local SQLite runs + `ShipBridge` | Redacted stderr warning only |

All updated commands accept `--server-url` and `--credential-file` plus `--credential-origin` and `--project`. They support `--json` and `--format json`. Every command emits `[exit:N | Xs]` on stderr via `withSignal` (`ADR-004`).
