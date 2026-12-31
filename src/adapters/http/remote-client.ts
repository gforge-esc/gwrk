/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import {
  DEFAULT_HOSTED_SECURITY_POLICY,
  evaluateOutboundCredentialTarget,
  redactAuthText,
  redactAuthUrl,
} from "../../domain/auth-policy.js";
import {
  type DecisionStatusFilter,
  type DecisionsResponse,
  DecisionsResponseSchema,
  type PlanCriticalResponse,
  PlanCriticalResponseSchema,
  type PlanFeatureDetailResponse,
  PlanFeatureDetailResponseSchema,
  type PlanFeaturesResponse,
  PlanFeaturesResponseSchema,
  type PlanStageFilter,
  type PlanSyncResponse,
  PlanSyncResponseSchema,
  type PlanVerifyResponse,
  PlanVerifyResponseSchema,
  type PlanWavesResponse,
  PlanWavesResponseSchema,
  type PostRunRequest,
  type PostRunResponse,
  PostRunResponseSchema,
  type ProjectsResponse,
  ProjectsResponseSchema,
  type RunDetailResponse,
  RunDetailResponseSchema,
  type RunsListResponse,
  RunsListResponseSchema,
} from "../../domain/plan-api.js";
import type { NotifyRedactionInput } from "../../domain/slack-delivery.js";
import type { HttpClientCredentialPort } from "../../ports/auth-port.js";

const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS =
  DEFAULT_HOSTED_SECURITY_POLICY.remoteCliTimeoutSeconds * 1000;
const MAX_ERROR_BODY_CHARS = 512;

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
  readonly serverCode?: string;
  readonly safeUrl: string;

  constructor(
    code: RemoteClientErrorCode,
    message: string,
    safeUrl: string,
    statusCode?: number,
    serverCode?: string,
  ) {
    super(redactAuthText(message));
    this.name = "RemoteClientError";
    this.code = code;
    this.safeUrl = redactAuthUrl(safeUrl);
    if (statusCode !== undefined) {
      this.statusCode = statusCode;
    }
    if (serverCode !== undefined) {
      this.serverCode = serverCode;
    }
  }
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
    readonly project?: {
      readonly githubRepo?: string;
    };
  };
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveRemoteServerConfig(
  input: ResolveRemoteServerConfigInput,
): RemoteServerConfig | null {
  const serverUrl =
    nonEmpty(input.flags?.serverUrl) ??
    nonEmpty(input.env?.GWRK_SERVER_URL) ??
    nonEmpty(input.config?.server?.remoteUrl);

  if (!serverUrl) {
    return null;
  }

  const credentialFile =
    nonEmpty(input.flags?.credentialFile) ??
    nonEmpty(input.env?.GWRK_CREDENTIAL_FILE) ??
    nonEmpty(input.config?.server?.credentialFile);

  const credentialOrigin =
    nonEmpty(input.flags?.credentialOrigin) ??
    nonEmpty(input.env?.GWRK_CREDENTIAL_ORIGIN) ??
    nonEmpty(input.config?.server?.credentialOrigin);

  const projectSelector =
    nonEmpty(input.flags?.project) ??
    nonEmpty(input.env?.GWRK_PROJECT) ??
    nonEmpty(input.config?.project?.githubRepo);

  return {
    serverUrl,
    ...(credentialFile !== undefined ? { credentialFile } : {}),
    ...(credentialOrigin !== undefined ? { credentialOrigin } : {}),
    projectSelector,
  };
}

export interface RemoteServerClientOptions {
  readonly baseUrl: string;
  readonly credentials?: HttpClientCredentialPort;
  readonly boundOrigin?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

interface SafeParseSchema<T> {
  safeParse(
    data: unknown,
  ):
    | { readonly success: true; readonly data: T }
    | { readonly success: false; readonly error: { readonly message: string } };
}

function clampTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return MAX_TIMEOUT_MS;
  }
  return Math.min(
    MAX_TIMEOUT_MS,
    Math.max(MIN_TIMEOUT_MS, Math.trunc(timeoutMs)),
  );
}

function isRedirectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (/redirect/i.test(error.message)) return true;
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error && /redirect/i.test(cause.message)) {
    return true;
  }
  return false;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function extractErrorInfo(
  bodyText: string,
  status: number,
): { detail: string; serverCode?: string } {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) {
    return { detail: `HTTP ${status}` };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      const message =
        typeof record.error === "string"
          ? record.error
          : typeof record.message === "string"
            ? record.message
            : undefined;
      const serverCode =
        typeof record.code === "string" && record.code.trim().length > 0
          ? record.code.trim()
          : undefined;
      if (message && message.trim().length > 0) {
        return {
          detail: message.trim().slice(0, MAX_ERROR_BODY_CHARS),
          ...(serverCode !== undefined ? { serverCode } : {}),
        };
      }
      if (serverCode !== undefined) {
        return { detail: `HTTP ${status}`, serverCode };
      }
    }
  } catch {
    // Fall back to truncated raw body text.
  }
  return { detail: trimmed.slice(0, MAX_ERROR_BODY_CHARS) };
}

const NotifyOkSchema: SafeParseSchema<{ ok: true }> = {
  safeParse(data: unknown) {
    if (
      typeof data === "object" &&
      data !== null &&
      (data as { ok?: unknown }).ok === true
    ) {
      return { success: true, data: { ok: true } };
    }
    return {
      success: false,
      error: { message: "Expected response with { ok: true }" },
    };
  },
};

export class RemoteServerClient {
  private readonly baseUrl: string;
  private readonly credentials?: HttpClientCredentialPort;
  private readonly boundOrigin?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: RemoteServerClientOptions) {
    this.baseUrl = options.baseUrl;
    this.credentials = options.credentials;
    this.boundOrigin = options.boundOrigin;
    this.timeoutMs = clampTimeoutMs(options.timeoutMs);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private buildUrl(
    endpointPath: string,
    query?: Readonly<Record<string, string | undefined>>,
  ): string {
    let parsedBase: URL;
    try {
      parsedBase = new URL(this.baseUrl);
    } catch {
      throw new RemoteClientError(
        "PROFILE_INVALID",
        "Remote server baseUrl is not a valid URL",
        this.baseUrl,
      );
    }

    if (parsedBase.protocol !== "https:" && parsedBase.protocol !== "http:") {
      throw new RemoteClientError(
        "PROFILE_INVALID",
        "Remote server baseUrl must use http or https",
        this.baseUrl,
      );
    }

    const basePrefix = parsedBase.pathname.replace(/\/+$/, "");
    const cleanPath = endpointPath.startsWith("/")
      ? endpointPath
      : `/${endpointPath}`;

    const url = new URL(parsedBase.toString());
    url.pathname = `${basePrefix}${cleanPath}`;
    url.search = "";
    url.hash = "";

    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) {
          url.searchParams.set(key, value);
        }
      }
    }

    return url.toString();
  }

  private async resolveAuthorizationHeader(
    targetUrl: string,
    safeUrl: string,
  ): Promise<string | undefined> {
    if (this.boundOrigin !== undefined) {
      const boundCheck = evaluateOutboundCredentialTarget({
        targetUrl,
        boundOrigin: this.boundOrigin,
      });
      if (!boundCheck.ok) {
        throw new RemoteClientError(
          boundCheck.code,
          boundCheck.message,
          safeUrl,
        );
      }
    }

    if (!this.credentials) {
      return undefined;
    }

    const resolved = await this.credentials.resolveBearerForUrl({ targetUrl });
    if (!resolved.ok) {
      throw new RemoteClientError(resolved.code, resolved.message, safeUrl);
    }

    if (resolved.bearerToken === null) {
      return undefined;
    }

    const effectiveOrigin = resolved.boundOrigin ?? this.boundOrigin ?? "";
    const credCheck = evaluateOutboundCredentialTarget({
      targetUrl,
      boundOrigin: effectiveOrigin,
    });
    if (!credCheck.ok) {
      throw new RemoteClientError(credCheck.code, credCheck.message, safeUrl);
    }

    return `Bearer ${resolved.bearerToken}`;
  }

  private async request<T>(options: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly query?: Readonly<Record<string, string | undefined>>;
    readonly body?: unknown;
    readonly schema: SafeParseSchema<T>;
  }): Promise<T> {
    const targetUrl = this.buildUrl(options.path, options.query);
    const safeUrl = redactAuthUrl(targetUrl);
    const authorization = await this.resolveAuthorizationHeader(
      targetUrl,
      safeUrl,
    );

    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (authorization !== undefined) {
      headers.Authorization = authorization;
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(targetUrl, {
        method: options.method,
        headers,
        redirect: "error",
        signal: controller.signal,
        ...(options.body !== undefined
          ? { body: JSON.stringify(options.body) }
          : {}),
      });
    } catch (error: unknown) {
      clearTimeout(timer);
      if (timedOut || isAbortError(error)) {
        throw new RemoteClientError(
          "TIMEOUT",
          `Remote request timed out after ${this.timeoutMs}ms`,
          safeUrl,
        );
      }
      if (isRedirectError(error)) {
        throw new RemoteClientError(
          "REDIRECT_DENIED",
          "Remote server redirect denied by security policy",
          safeUrl,
        );
      }
      throw new RemoteClientError(
        "NETWORK_ERROR",
        `Remote request failed: ${error instanceof Error ? error.message : String(error)}`,
        safeUrl,
      );
    }

    try {
      if (response.status >= 300 && response.status < 400) {
        try {
          void response.body?.cancel().catch(() => {});
        } catch {
          // Ignore body cancel errors on rejected redirects.
        }
        throw new RemoteClientError(
          "REDIRECT_DENIED",
          `Remote server responded with redirect status ${response.status}`,
          safeUrl,
          response.status,
        );
      }

      if (!response.ok) {
        let bodyText = "";
        try {
          bodyText = await response.text();
        } catch {
          bodyText = "";
        }
        const { detail, serverCode } = extractErrorInfo(
          bodyText,
          response.status,
        );
        throw new RemoteClientError(
          "HTTP_ERROR",
          `HTTP ${response.status}: ${detail}`,
          safeUrl,
          response.status,
          serverCode,
        );
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch (error: unknown) {
        if (timedOut || isAbortError(error)) {
          throw new RemoteClientError(
            "TIMEOUT",
            `Remote response timed out after ${this.timeoutMs}ms`,
            safeUrl,
            response.status,
          );
        }
        throw new RemoteClientError(
          "INVALID_RESPONSE",
          "Remote server returned invalid JSON",
          safeUrl,
          response.status,
        );
      }

      const validated = options.schema.safeParse(rawJson);
      if (!validated.success) {
        throw new RemoteClientError(
          "INVALID_RESPONSE",
          `Remote server response failed schema validation: ${validated.error.message}`,
          safeUrl,
          response.status,
        );
      }

      return validated.data;
    } finally {
      clearTimeout(timer);
    }
  }

  getProjects(): Promise<ProjectsResponse> {
    return this.request({
      method: "GET",
      path: "/api/projects",
      schema: ProjectsResponseSchema,
    });
  }

  getPlanFeatures(params?: {
    project?: string;
    stage?: PlanStageFilter;
    q?: string;
  }): Promise<PlanFeaturesResponse> {
    return this.request({
      method: "GET",
      path: "/api/plan/features",
      query: {
        project: params?.project,
        stage: params?.stage,
        q: params?.q,
      },
      schema: PlanFeaturesResponseSchema,
    });
  }

  getPlanFeatureDetail(
    featureId: string,
    params?: { project?: string },
  ): Promise<PlanFeatureDetailResponse> {
    return this.request({
      method: "GET",
      path: `/api/plan/features/${encodeURIComponent(featureId)}`,
      query: {
        project: params?.project,
      },
      schema: PlanFeatureDetailResponseSchema,
    });
  }

  getPlanWaves(params?: {
    project?: string;
    all?: boolean;
  }): Promise<PlanWavesResponse> {
    return this.request({
      method: "GET",
      path: "/api/plan/waves",
      query: {
        project: params?.project,
        all: params?.all !== undefined ? String(params.all) : undefined,
      },
      schema: PlanWavesResponseSchema,
    });
  }

  getPlanCritical(params?: {
    project?: string;
  }): Promise<PlanCriticalResponse> {
    return this.request({
      method: "GET",
      path: "/api/plan/critical",
      query: {
        project: params?.project,
      },
      schema: PlanCriticalResponseSchema,
    });
  }

  getPlanVerify(params?: { project?: string }): Promise<PlanVerifyResponse> {
    return this.request({
      method: "GET",
      path: "/api/plan/verify",
      query: {
        project: params?.project,
      },
      schema: PlanVerifyResponseSchema,
    });
  }

  syncPlan(params?: { project?: string }): Promise<PlanSyncResponse> {
    return this.request({
      method: "POST",
      path: "/api/plan/sync",
      body: params?.project ? { project: params.project } : {},
      schema: PlanSyncResponseSchema,
    });
  }

  getDecisions(params?: {
    project?: string;
    status?: DecisionStatusFilter;
  }): Promise<DecisionsResponse> {
    return this.request({
      method: "GET",
      path: "/api/decisions",
      query: {
        project: params?.project,
        status: params?.status,
      },
      schema: DecisionsResponseSchema,
    });
  }

  listRuns(params?: {
    project?: string;
    feature?: string;
    limit?: number;
  }): Promise<RunsListResponse> {
    return this.request({
      method: "GET",
      path: "/api/runs",
      query: {
        project: params?.project,
        feature: params?.feature,
        limit: params?.limit !== undefined ? String(params.limit) : undefined,
      },
      schema: RunsListResponseSchema,
    });
  }

  getRunDetail(
    runId: number,
    params?: { project?: string },
  ): Promise<RunDetailResponse> {
    return this.request({
      method: "GET",
      path: "/api/runs",
      query: {
        runId: String(runId),
        project: params?.project,
      },
      schema: RunDetailResponseSchema,
    });
  }

  reportRun(body: PostRunRequest): Promise<PostRunResponse> {
    return this.request({
      method: "POST",
      path: "/api/runs",
      body,
      schema: PostRunResponseSchema,
    });
  }

  notify(body: NotifyRedactionInput): Promise<{ ok: true }> {
    return this.request({
      method: "POST",
      path: "/api/notify",
      body,
      schema: NotifyOkSchema,
    });
  }
}
