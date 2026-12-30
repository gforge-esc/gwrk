/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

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

describe.skip("FR-009: enforces HTTPS origin binding, redirect error, timeout, and error redaction", () => {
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
        },
        config: {
          server: {
            remoteUrl: "https://config.gforge.ai",
            credentialFile: "/cfg/cred",
          },
        },
      }),
    ).toEqual({
      serverUrl: "https://flag.gforge.ai",
      credentialFile: "/env/cred",
      credentialOrigin: "https://flag.gforge.ai",
      projectSelector: "alpha",
    });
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
});
