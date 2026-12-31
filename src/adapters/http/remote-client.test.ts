/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { HttpClientCredentialPort } from "../../ports/auth-port.js";

const ORIGIN = "https://gwrk.gforge.ai";
const CANARY_TOKEN =
  "gwrk_v1.cred_remote_01.ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmno_0";

function makeCredPort(boundOrigin: string = ORIGIN): HttpClientCredentialPort {
  return {
    resolveBearerForUrl: vi.fn(async ({ targetUrl }) => {
      const parsed = new URL(targetUrl);
      if (parsed.protocol !== "https:") {
        return {
          ok: false as const,
          code: "HTTPS_REQUIRED" as const,
          message: "HTTPS required",
        };
      }
      if (parsed.origin !== boundOrigin) {
        return {
          ok: false as const,
          code: "ORIGIN_MISMATCH" as const,
          message: "Origin mismatch",
        };
      }
      return {
        ok: true as const,
        bearerToken: CANARY_TOKEN,
        boundOrigin,
      };
    }),
  };
}

describe("FR-009: enforces HTTPS origin binding, redirect error, timeout, and error redaction", () => {
  it("TR-009 US-007 resolves remote server config with flags > env > config precedence and null fallback", async () => {
    const remoteClientModule = "./remote-client.js";
    const { resolveRemoteServerConfig } = await import(remoteClientModule);
    expect(resolveRemoteServerConfig({})).toBeNull();

    expect(
      resolveRemoteServerConfig({
        config: {
          server: {
            remoteUrl: "https://config.gforge.ai",
            credentialFile: "/cfg/cred",
            credentialOrigin: "https://config.gforge.ai",
          },
        },
      }),
    ).toEqual({
      serverUrl: "https://config.gforge.ai",
      credentialFile: "/cfg/cred",
      credentialOrigin: "https://config.gforge.ai",
      projectSelector: undefined,
    });

    expect(
      resolveRemoteServerConfig({
        flags: {
          serverUrl: "https://flag.gforge.ai",
          project: "alpha",
        },
        env: {
          GWRK_SERVER_URL: "https://env.gforge.ai",
          GWRK_CREDENTIAL_FILE: "/env/cred",
          GWRK_CREDENTIAL_ORIGIN: "https://flag.gforge.ai",
          GWRK_PROJECT: "env-project",
        },
        config: {
          server: {
            remoteUrl: "https://config.gforge.ai",
            credentialFile: "/cfg/cred",
          },
          project: {
            githubRepo: "org/config-repo",
          },
        },
      }),
    ).toEqual({
      serverUrl: "https://flag.gforge.ai",
      credentialFile: "/env/cred",
      credentialOrigin: "https://flag.gforge.ai",
      projectSelector: "alpha",
    });

    expect(
      resolveRemoteServerConfig({
        env: { GWRK_PROJECT: "env-project" },
        config: {
          server: { remoteUrl: "https://config.gforge.ai" },
          project: { githubRepo: "org/config-repo" },
        },
      })?.projectSelector,
    ).toBe("env-project");

    expect(
      resolveRemoteServerConfig({
        env: { GWRK_PROJECT: "   " },
        config: {
          server: { remoteUrl: "https://config.gforge.ai" },
          project: { githubRepo: "org/config-repo" },
        },
      })?.projectSelector,
    ).toBe("org/config-repo");

    expect(
      resolveRemoteServerConfig({
        config: {
          server: { remoteUrl: "https://config.gforge.ai" },
        },
      })?.projectSelector,
    ).toBeUndefined();
  });

  it("TR-009 US-007 rejects http:// targets and mismatched origins before any fetch call", async () => {
    const remoteClientModule = "./remote-client.js";
    const { RemoteServerClient } = await import(remoteClientModule);
    const fetchMock = vi.fn();

    const httpClient = new RemoteServerClient({
      baseUrl: "http://gwrk.gforge.ai",
      boundOrigin: ORIGIN,
      credentials: makeCredPort(ORIGIN),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await expect(httpClient.getProjects()).rejects.toMatchObject({
      name: "RemoteClientError",
      code: "HTTPS_REQUIRED",
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const mismatchClient = new RemoteServerClient({
      baseUrl: "https://other.example.com",
      boundOrigin: ORIGIN,
      credentials: makeCredPort(ORIGIN),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await expect(mismatchClient.getProjects()).rejects.toMatchObject({
      name: "RemoteClientError",
      code: "ORIGIN_MISMATCH",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("TR-009 US-007 passes redirect: error, maps redirect denial, and aborts on bounded timeout", async () => {
    const remoteClientModule = "./remote-client.js";
    const { RemoteServerClient } = await import(remoteClientModule);
    const redirectFetch = vi.fn(async (_url, init?: RequestInit) => {
      expect(init?.redirect).toBe("error");
      const err = new TypeError("redirect mode is set to error");
      throw err;
    });

    const redirectClient = new RemoteServerClient({
      baseUrl: ORIGIN,
      boundOrigin: ORIGIN,
      credentials: makeCredPort(ORIGIN),
      fetchImpl: redirectFetch as unknown as typeof fetch,
    });
    await expect(redirectClient.getProjects()).rejects.toMatchObject({
      code: "REDIRECT_DENIED",
    });

    const slowFetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const abortErr = new Error("The operation was aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          });
        }),
    );

    const timeoutClient = new RemoteServerClient({
      baseUrl: ORIGIN,
      boundOrigin: ORIGIN,
      credentials: makeCredPort(ORIGIN),
      timeoutMs: 1000,
      fetchImpl: slowFetch as unknown as typeof fetch,
    });
    await expect(timeoutClient.getProjects()).rejects.toMatchObject({
      code: "TIMEOUT",
    });
  }, 5_000);

  it("TR-009 US-007 redacts bearer tokens in HTTP/network errors and validates Zod responses", async () => {
    const remoteClientModule = "./remote-client.js";
    const { RemoteClientError, RemoteServerClient } = await import(
      remoteClientModule
    );
    const errorFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          ok: false,
          error: `Rejected token Bearer ${CANARY_TOKEN}`,
        }),
        {
          status: 403,
          headers: { "content-type": "application/json" },
        },
      );
    });

    const errorClient = new RemoteServerClient({
      baseUrl: ORIGIN,
      boundOrigin: ORIGIN,
      credentials: makeCredPort(ORIGIN),
      fetchImpl: errorFetch as unknown as typeof fetch,
    });

    try {
      await errorClient.getProjects();
      throw new Error("Expected RemoteClientError");
    } catch (err) {
      expect(err).toBeInstanceOf(RemoteClientError);
      const rErr = err as InstanceType<typeof RemoteClientError>;
      expect(rErr.code).toBe("HTTP_ERROR");
      expect(rErr.statusCode).toBe(403);
      expect(rErr.message).not.toContain(CANARY_TOKEN);
      expect(rErr.safeUrl).toContain("https://gwrk.gforge.ai/api/projects");
    }

    const ambiguousFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          ok: false,
          code: "AMBIGUOUS_PROJECT_SELECTION",
          error: "Select one project explicitly.",
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    });
    const ambiguousClient = new RemoteServerClient({
      baseUrl: ORIGIN,
      boundOrigin: ORIGIN,
      credentials: makeCredPort(ORIGIN),
      fetchImpl: ambiguousFetch as unknown as typeof fetch,
    });
    await expect(ambiguousClient.getPlanFeatures()).rejects.toMatchObject({
      code: "HTTP_ERROR",
      statusCode: 400,
      serverCode: "AMBIGUOUS_PROJECT_SELECTION",
    });

    const invalidSchemaFetch = vi.fn(async () => {
      return new Response(JSON.stringify({ wrong: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const invalidClient = new RemoteServerClient({
      baseUrl: ORIGIN,
      boundOrigin: ORIGIN,
      credentials: makeCredPort(ORIGIN),
      fetchImpl: invalidSchemaFetch as unknown as typeof fetch,
    });
    await expect(invalidClient.getProjects()).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });

    const okFetch = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toBe(`${ORIGIN}/api/runs`);
        expect(init?.method).toBe("POST");
        expect(init?.redirect).toBe("error");
        expect((init?.headers as Record<string, string>).Authorization).toBe(
          `Bearer ${CANARY_TOKEN}`,
        );
        return new Response(
          JSON.stringify({ ok: true, runId: 99, projectId: "proj-alpha" }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    );
    const okClient = new RemoteServerClient({
      baseUrl: ORIGIN,
      boundOrigin: ORIGIN,
      credentials: makeCredPort(ORIGIN),
      fetchImpl: okFetch as unknown as typeof fetch,
    });
    const posted = await okClient.reportRun({
      featureId: "057-remote",
      command: "ship",
      prNumber: 77,
      prUrl: "https://github.com/org/alpha/pull/77",
    });
    expect(posted).toEqual({ ok: true, runId: 99, projectId: "proj-alpha" });
  });

  it("TR-009 US-007 routes plan, decisions, runs, and notify endpoints and redacts network errors", async () => {
    const { RemoteClientError, RemoteServerClient } = await import(
      "./remote-client.js"
    );

    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const responses: Record<string, unknown> = {
      "GET /api/plan/features?project=alpha&stage=open&q=remote": {
        projectId: "proj-alpha",
        features: [],
        lifecycleCounts: {
          SHIPPED: 0,
          IN_PROGRESS: 0,
          DEFINED: 0,
          SPECIFIED: 0,
          PLANNED: 0,
          CLOSED: 0,
          total: 0,
        },
      },
      "GET /api/plan/features/057-remote?project=alpha": {
        projectId: "proj-alpha",
        feature: {
          id: "057-remote",
          name: "Remote",
          status: "IN_PROGRESS",
          spTotal: 4,
          phases: [],
        },
        phases: [],
        commitments: [],
        openPrs: [],
        recentRuns: [],
      },
      "GET /api/plan/waves?project=alpha&all=true": {
        projectId: "proj-alpha",
        all: true,
        waves: [],
      },
      "GET /api/plan/critical?project=alpha": {
        projectId: "proj-alpha",
        path: [],
        warnings: [],
      },
      "GET /api/plan/verify?project=alpha": {
        projectId: "proj-alpha",
        results: [],
        inversions: [],
        driftCount: 0,
      },
      "POST /api/plan/sync": {
        ok: true,
        projectId: "proj-alpha",
        sync: {
          added: [],
          skipped: [],
          phasesInserted: 0,
          pruned: [],
          reconciled: [],
        },
      },
      "GET /api/decisions?project=alpha&status=Decided": {
        projectId: "proj-alpha",
        rows: [],
        hash: null,
        indexCheck: { ok: true, divergent: [], message: null },
        citationSummary: { ok: true, findingCount: 0, findings: [] },
      },
      "GET /api/runs?project=alpha&feature=057-remote&limit=10": {
        projectId: "proj-alpha",
        runs: [],
      },
      "GET /api/runs?runId=42&project=alpha": {
        projectId: "proj-alpha",
        run: {
          id: 42,
          projectId: "proj-alpha",
          featureId: "057-remote",
          phaseId: "phase-04",
          command: "ship",
          agentBackend: "agy",
          model: null,
          workflow: null,
          attempt: 1,
          startedAt: null,
          finishedAt: null,
          exitCode: 0,
          durationS: 12,
          gateResult: "PASS",
          reviewVerdict: "GO",
          retryReason: null,
          filesChanged: null,
          linesAdded: null,
          linesDeleted: null,
          prNumber: null,
          prUrl: null,
          status: "completed",
          mergeCommitSha: null,
          deviceId: null,
          hostname: null,
          tokensIn: null,
          tokensOut: null,
          costUsd: null,
          logSnippet: null,
        },
      },
      "POST /api/notify": { ok: true },
    };

    const routeFetch = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        const parsed = new URL(String(url));
        const key = `${init?.method ?? "GET"} ${parsed.pathname}${parsed.search}`;
        calls.push({
          url: String(url),
          method: init?.method ?? "GET",
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        const payload = responses[key];
        if (!payload) {
          return new Response(JSON.stringify({ error: `Unexpected ${key}` }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    const client = new RemoteServerClient({
      baseUrl: `${ORIGIN}/`,
      boundOrigin: ORIGIN,
      credentials: makeCredPort(ORIGIN),
      fetchImpl: routeFetch as unknown as typeof fetch,
    });

    await expect(
      client.getPlanFeatures({ project: "alpha", stage: "open", q: "remote" }),
    ).resolves.toMatchObject({ projectId: "proj-alpha" });
    await expect(
      client.getPlanFeatureDetail("057-remote", { project: "alpha" }),
    ).resolves.toMatchObject({ feature: { id: "057-remote" } });
    await expect(
      client.getPlanWaves({ project: "alpha", all: true }),
    ).resolves.toMatchObject({ all: true });
    await expect(
      client.getPlanCritical({ project: "alpha" }),
    ).resolves.toMatchObject({ path: [] });
    await expect(
      client.getPlanVerify({ project: "alpha" }),
    ).resolves.toMatchObject({ driftCount: 0 });
    await expect(client.syncPlan({ project: "alpha" })).resolves.toMatchObject({
      ok: true,
    });
    await expect(
      client.getDecisions({ project: "alpha", status: "Decided" }),
    ).resolves.toMatchObject({ projectId: "proj-alpha" });
    await expect(
      client.listRuns({ project: "alpha", feature: "057-remote", limit: 10 }),
    ).resolves.toMatchObject({ runs: [] });
    await expect(
      client.getRunDetail(42, { project: "alpha" }),
    ).resolves.toMatchObject({ run: { id: 42 } });
    await expect(
      client.notify({
        type: "review_ready",
        projectId: "proj-alpha",
        feature: "057-remote",
      }),
    ).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(10);

    const networkErrClient = new RemoteServerClient({
      baseUrl: ORIGIN,
      boundOrigin: ORIGIN,
      credentials: makeCredPort(ORIGIN),
      fetchImpl: vi.fn(async () => {
        throw new Error(`Socket reset with Bearer ${CANARY_TOKEN}`);
      }) as unknown as typeof fetch,
    });
    try {
      await networkErrClient.getProjects();
      throw new Error("Expected RemoteClientError");
    } catch (err) {
      expect(err).toBeInstanceOf(RemoteClientError);
      const rErr = err as InstanceType<typeof RemoteClientError>;
      expect(rErr.code).toBe("NETWORK_ERROR");
      expect(rErr.message).not.toContain(CANARY_TOKEN);
      expect(rErr.cause).toBeUndefined();
      expect(inspect(rErr)).not.toContain(CANARY_TOKEN);
    }

    const abortErrClient = new RemoteServerClient({
      baseUrl: ORIGIN,
      boundOrigin: ORIGIN,
      credentials: makeCredPort(ORIGIN),
      fetchImpl: vi.fn(async () => {
        const abortErr = new Error(
          `Request aborted with Bearer ${CANARY_TOKEN}`,
        );
        abortErr.name = "AbortError";
        throw abortErr;
      }) as unknown as typeof fetch,
    });
    try {
      await abortErrClient.getProjects();
      throw new Error("Expected RemoteClientError");
    } catch (err) {
      expect(err).toBeInstanceOf(RemoteClientError);
      const rErr = err as InstanceType<typeof RemoteClientError>;
      expect(rErr.code).toBe("TIMEOUT");
      expect(rErr.message).not.toContain(CANARY_TOKEN);
      expect(rErr.cause).toBeUndefined();
      expect(inspect(rErr)).not.toContain(CANARY_TOKEN);
    }

    const redirectErrClient = new RemoteServerClient({
      baseUrl: ORIGIN,
      boundOrigin: ORIGIN,
      credentials: makeCredPort(ORIGIN),
      fetchImpl: vi.fn(async () => {
        throw new TypeError(
          `redirect mode is set to error for Bearer ${CANARY_TOKEN}`,
        );
      }) as unknown as typeof fetch,
    });
    try {
      await redirectErrClient.getProjects();
      throw new Error("Expected RemoteClientError");
    } catch (err) {
      expect(err).toBeInstanceOf(RemoteClientError);
      const rErr = err as InstanceType<typeof RemoteClientError>;
      expect(rErr.code).toBe("REDIRECT_DENIED");
      expect(rErr.message).not.toContain(CANARY_TOKEN);
      expect(rErr.cause).toBeUndefined();
      expect(inspect(rErr)).not.toContain(CANARY_TOKEN);
    }

    const invalidJsonErrClient = new RemoteServerClient({
      baseUrl: ORIGIN,
      boundOrigin: ORIGIN,
      credentials: makeCredPort(ORIGIN),
      fetchImpl: vi.fn(async () => {
        return {
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError(
              `Invalid JSON containing Bearer ${CANARY_TOKEN}`,
            );
          },
        } as unknown as Response;
      }) as unknown as typeof fetch,
    });
    try {
      await invalidJsonErrClient.getProjects();
      throw new Error("Expected RemoteClientError");
    } catch (err) {
      expect(err).toBeInstanceOf(RemoteClientError);
      const rErr = err as InstanceType<typeof RemoteClientError>;
      expect(rErr.code).toBe("INVALID_RESPONSE");
      expect(rErr.message).not.toContain(CANARY_TOKEN);
      expect(rErr.cause).toBeUndefined();
      expect(inspect(rErr)).not.toContain(CANARY_TOKEN);
    }

    const bodyTimeoutErrClient = new RemoteServerClient({
      baseUrl: ORIGIN,
      boundOrigin: ORIGIN,
      credentials: makeCredPort(ORIGIN),
      fetchImpl: vi.fn(async () => {
        return {
          ok: true,
          status: 200,
          json: async () => {
            const abortErr = new Error(
              `Body read aborted with Bearer ${CANARY_TOKEN}`,
            );
            abortErr.name = "AbortError";
            throw abortErr;
          },
        } as unknown as Response;
      }) as unknown as typeof fetch,
    });
    try {
      await bodyTimeoutErrClient.getProjects();
      throw new Error("Expected RemoteClientError");
    } catch (err) {
      expect(err).toBeInstanceOf(RemoteClientError);
      const rErr = err as InstanceType<typeof RemoteClientError>;
      expect(rErr.code).toBe("TIMEOUT");
      expect(rErr.message).not.toContain(CANARY_TOKEN);
      expect(rErr.cause).toBeUndefined();
      expect(inspect(rErr)).not.toContain(CANARY_TOKEN);
    }
  });
});
