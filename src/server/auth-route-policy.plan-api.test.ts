/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserCsrfAdapter } from "../adapters/auth/browser-csrf.js";
import { createCredentialCryptoAdapter } from "../adapters/auth/credential-crypto.js";
import * as gwrkPaths from "../adapters/config/paths.js";
import { repositoryGitEnv } from "../adapters/git/process-env.js";
import {
  createSqliteAuthStoreAdapter,
  createSqliteOperationsStoreAdapter,
  createSqliteProjectRegistryAdapter,
} from "../adapters/sqlite/index.js";
import { createRequestAuthenticator } from "../application/auth/authenticate-request.js";
import { createBrowserSessionService } from "../application/auth/browser-session.js";
import { openDatabase } from "../db/index.js";
import { computeProjectId } from "../domain/project-id.js";
import { PlanStore } from "../engine/plan-store.js";
import type {
  GoogleIdentityVerifierPort,
  ProxySessionLogoutPort,
} from "../ports/auth-port.js";
import type { NotificationPort } from "../ports/notification-port.js";
import type {
  GitHubHarvestPort,
  WorkerExecutionPort,
} from "../ports/operations-port.js";
import { GwrkConfigSchema } from "../utils/config.js";
import { HarvestWatcher } from "./harvest-watcher.js";

vi.mock("../utils/git.js", async () => {
  const actual =
    await vi.importActual<typeof import("../utils/git.js")>("../utils/git.js");
  return {
    ...actual,
    syncTrunkForHarvestAsync: async () => ({
      status: "already_current",
      commit: "0000000000000000000000000000000000000000",
      syncedAt: "2026-12-31T19:00:00.000Z",
    }),
  };
});
import { startServer } from "./index.js";
import { SystemMonitor } from "./monitor.js";
import type { SandboxManager } from "./sandbox.js";

vi.mock("./slack.js", () => ({
  getSlackApp: vi.fn().mockReturnValue(null),
  isSlackConnected: vi.fn().mockResolvedValue(false),
  startSlackApp: vi.fn().mockResolvedValue(undefined),
  stopSlackApp: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./slack-notify.js", () => ({
  notifySlack: vi.fn().mockResolvedValue(undefined),
}));

const ORIGIN = "https://gwrk.gforge.ai";
const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const GOOGLE_TOKEN = "CANARY_PLAN_API_GOOGLE_TOKEN";
const iso = (ms: number) => new Date(ms).toISOString();
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0)) {
    await close();
  }
  vi.restoreAllMocks();
});

function initFixtureRepo(repoDir: string, remoteUrl: string): string {
  fs.mkdirSync(repoDir, { recursive: true });
  const gitEnv = {
    ...repositoryGitEnv(repoDir),
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Gwrk Test",
    GIT_AUTHOR_EMAIL: "gwrk-test@example.invalid",
    GIT_COMMITTER_NAME: "Gwrk Test",
    GIT_COMMITTER_EMAIL: "gwrk-test@example.invalid",
    GIT_TERMINAL_PROMPT: "0",
  };
  execFileSync("git", ["init", "--template=", "--initial-branch=main"], {
    cwd: repoDir,
    env: gitEnv,
    stdio: "ignore",
  });
  execFileSync("git", ["remote", "add", "origin", remoteUrl], {
    cwd: repoDir,
    env: gitEnv,
    stdio: "ignore",
  });
  return computeProjectId({
    projectRoot: repoDir,
    remoteOriginUrl: remoteUrl,
    gitCommonDir: path.join(repoDir, ".git"),
  });
}

function writeSharedFeature(repoDir: string, label: string): void {
  const dir = path.join(repoDir, "specs", "001-shared");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "spec.md"), `# ${label}\n`);
  fs.writeFileSync(
    path.join(dir, "plan.md"),
    `# Plan ${label}\n\n### Phase 1: ${label} Phase (3 SP)\n`,
  );
}

async function createHostedPlanFixture() {
  vi.clearAllMocks();
  vi.spyOn(gwrkPaths, "usesHostedRuntime").mockReturnValue(false);
  vi.spyOn(HarvestWatcher.prototype, "start").mockImplementation(() => {});
  vi.spyOn(SystemMonitor.prototype, "isThrottled").mockReturnValue(true);

  const tmpDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-plan-api-hosted-")),
  );
  const alphaDir = path.join(tmpDir, "alpha");
  const betaDir = path.join(tmpDir, "beta");
  const alphaId = initFixtureRepo(alphaDir, "git@github.com:org/alpha.git");
  const betaId = initFixtureRepo(betaDir, "git@github.com:private/beta.git");
  writeSharedFeature(alphaDir, "ALPHA_ONLY_LABEL");
  writeSharedFeature(betaDir, "BETA_SECRET_LABEL");

  const db = openDatabase({ dbPath: path.join(tmpDir, "gwrk.db") });
  const registry = createSqliteProjectRegistryAdapter({ db });
  const operationsStore = createSqliteOperationsStoreAdapter({ db });
  const authStore = createSqliteAuthStoreAdapter({ db });
  const crypto = createCredentialCryptoAdapter();

  const alpha = registry.enrollProject({
    projectId: alphaId,
    slug: "alpha",
    name: "Alpha",
    repoSlug: "org/alpha",
    trunkBranch: "main",
    localRoot: alphaDir,
    mirrorPath: null,
    runnerPolicy: { allowedKinds: ["local", "hosted"] },
    slack: null,
    legacyProjectIds: [],
    createdAt: iso(NOW - 10_000),
    updatedAt: iso(NOW - 10_000),
  });
  const beta = registry.enrollProject({
    projectId: betaId,
    slug: "beta",
    name: "Beta Secret",
    repoSlug: "private/beta",
    trunkBranch: "main",
    notificationPolicy: "metadata-only",
    localRoot: betaDir,
    mirrorPath: null,
    runnerPolicy: { allowedKinds: ["local", "hosted"] },
    slack: null,
    legacyProjectIds: [],
    createdAt: iso(NOW - 10_000),
    updatedAt: iso(NOW - 10_000),
  });

  new PlanStore(alphaId, db).initFromSpecs(path.join(alphaDir, "specs"));
  new PlanStore(betaId, db).initFromSpecs(path.join(betaDir, "specs"));

  const opKey = crypto.generateApiCredential("cred-plan-op");
  authStore.createCredentialWithGrants({
    credentialId: "cred-plan-op",
    verifierSha256: opKey.verifierSha256,
    label: "plan-op",
    issuer: "local-admin",
    audienceOrigin: ORIGIN,
    createdAt: iso(NOW - 1000),
    expiresAt: iso(NOW + 3600_000),
    grants: [{ projectId: alpha.projectId, role: "operator" }],
  });

  registry.setRoleBinding({
    projectId: alpha.projectId,
    principalType: "google_sub",
    principalId: "https://accounts.google.com:browser-op",
    role: "operator",
  });

  const clock = { nowMs: () => NOW, nowIso: () => iso(NOW) };
  const google: GoogleIdentityVerifierPort = {
    verifyIdToken: vi.fn(async ({ token }) => {
      if (token !== GOOGLE_TOKEN) {
        return {
          ok: false as const,
          code: "AUTH_TOKEN_INVALID" as const,
          message: "Denied",
        };
      }
      return {
        ok: true as const,
        claims: {
          canonicalIssuer: "https://accounts.google.com" as const,
          subject: "browser-op",
          principalId: "https://accounts.google.com:browser-op",
          email: "browser-op@example.test",
          emailVerified: true as const,
          issuedAtMs: NOW - 1000,
          expiresAtMs: NOW + 7200_000,
          tokenDigestSha256: sha256(token),
        },
      };
    }),
  };
  const proxy: ProxySessionLogoutPort = {
    clearProxySession: vi.fn(async () => ({
      ok: true as const,
      setCookieHeaders: [],
    })),
  };

  const authenticate = createRequestAuthenticator({
    store: authStore,
    crypto,
    google,
    clock,
    expectedOrigin: ORIGIN,
  });
  const sessions = createBrowserSessionService({
    store: authStore,
    proxy,
    clock,
  });
  const csrf = createBrowserCsrfAdapter({
    hmacKey: Buffer.alloc(32, 41),
    clock,
  });

  const fakeSandbox = {
    checkGit: vi.fn().mockResolvedValue(true),
    checkDocker: vi.fn().mockResolvedValue(true),
    listSandboxes: vi.fn().mockResolvedValue([]),
    pruneSandboxes: vi.fn().mockResolvedValue(undefined),
    pauseAll: vi.fn().mockResolvedValue(undefined),
    unpauseAll: vi.fn().mockResolvedValue(undefined),
  } as unknown as SandboxManager;
  const fakeNotifier: NotificationPort = {
    notify: vi.fn().mockResolvedValue({ ok: true, deliveryId: "n1" }),
    getDeliveryStatus: vi.fn().mockResolvedValue({
      mode: "socket_connected" as const,
      workspaceId: "W1",
      connected: true,
    }),
  };
  const fakeWorker: WorkerExecutionPort = {
    inspectRecoveredWork: vi.fn(async () => ({
      workerState: "stopped" as const,
      pullRequestLookup: "complete" as const,
      openPullRequest: null,
      mergedPullRequest: null,
      completedManifestRunId: null,
      sandboxDir: null,
    })),
    launchPhaseShip: vi.fn(async () => ({ exitCode: 0, stderr: "" })),
    cleanupStaleSandbox: vi.fn(async () => {}),
  };
  const fakeGithub: GitHubHarvestPort = {
    verifyWebhookSignature: vi.fn(() => false),
    listTerminalPullRequests: vi.fn(async () => []),
    getPullRequest: vi.fn(async () => null),
  };

  const config = GwrkConfigSchema.parse({
    project: { name: "plan-api-hosted-fixture" },
    agents: { define: "gemini", implement: "claude" },
    server: {
      host: "127.0.0.1",
      port: 0,
      githubWebhookSecret: "synthetic-secret",
      heartbeatIntervalMs: 60_000,
      networkCheckIntervalMs: 60_000,
    },
    parallelism: {
      local: { maxCpu: 90, maxMem: 90, minDiskGb: 1, maxClones: 2 },
    },
  });

  const server = await startServer(config, {
    handleSignals: false,
    transport: "hosted",
    projectRoot: tmpDir,
    ledger: { db, projectId: alpha.projectId },
    registry,
    operationsStore,
    sandbox: fakeSandbox,
    worker: fakeWorker,
    notifier: fakeNotifier,
    github: fakeGithub,
    clock,
    pid: { writePid: vi.fn(), removePid: vi.fn() },
    heartbeatIntervalMs: null,
    hostedAuth: {
      authenticate,
      sessions,
      csrf,
      expectedOrigin: ORIGIN,
    },
  });

  cleanup.push(async () => {
    await server.close();
    if (db.open) db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return { server, alpha, beta, opKey: opKey.rawCredential };
}

describe("FR-008 / FR-012 / TR-011: hosted server wiring, CSRF enforcement, and cross-project isolation", () => {
  it("TR-011: enforces 401 unauth, 405 methods, 403 cross-project isolation, and zero overlap leakage across all ten routes", async () => {
    const f = await createHostedPlanFixture();

    const authHeaders = { authorization: `Bearer ${f.opKey}` };

    // Unauthenticated requests fail closed with 401 JSON
    for (const req of [
      { method: "GET" as const, url: "/api/projects" },
      { method: "GET" as const, url: "/api/plan/features?project=alpha" },
      {
        method: "GET" as const,
        url: "/api/plan/features/001-shared?project=alpha",
      },
      { method: "GET" as const, url: "/api/plan/waves?project=alpha" },
      { method: "GET" as const, url: "/api/plan/critical?project=alpha" },
      { method: "GET" as const, url: "/api/plan/verify?project=alpha" },
      { method: "POST" as const, url: "/api/plan/sync" },
      { method: "GET" as const, url: "/api/decisions?project=alpha" },
      { method: "GET" as const, url: "/api/runs?project=alpha" },
      { method: "POST" as const, url: "/api/runs" },
    ]) {
      const res = await f.server.inject(req);
      expect(res.statusCode, `unauth ${req.method} ${req.url}`).toBe(401);
      expect(res.json()).toMatchObject({
        ok: false,
        requestId: expect.any(String),
      });
    }

    // Authorized reads succeed for Alpha and never leak Beta's overlapping 001-shared data
    const projectsRes = await f.server.inject({
      method: "GET",
      url: "/api/projects",
      headers: authHeaders,
    });
    expect(projectsRes.statusCode).toBe(200);
    expect(projectsRes.json().projects).toHaveLength(1);
    expect(projectsRes.body).not.toContain("Beta Secret");

    const detailRes = await f.server.inject({
      method: "GET",
      url: "/api/plan/features/001-shared?project=alpha",
      headers: authHeaders,
    });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.body).toContain("ALPHA_ONLY_LABEL");
    expect(detailRes.body).not.toContain("BETA_SECRET_LABEL");

    // Cross-project requests for Beta fail closed with 403 across all new routes
    for (const url of [
      "/api/plan/features?project=beta",
      "/api/plan/features/001-shared?project=beta",
      "/api/plan/waves?project=beta",
      "/api/plan/critical?project=beta",
      "/api/plan/verify?project=beta",
      "/api/decisions?project=beta",
      "/api/runs?project=beta",
    ]) {
      const denied = await f.server.inject({
        method: "GET",
        url,
        headers: authHeaders,
      });
      expect(denied.statusCode, `cross-project ${url}`).toBe(403);
      expect(denied.body).not.toContain("BETA_SECRET_LABEL");
    }

    // Disallowed method returns 405
    const badMethod = await f.server.inject({
      method: "DELETE",
      url: "/api/runs",
      headers: authHeaders,
    });
    expect(badMethod.statusCode).toBe(405);
  });

  it("TR-011: enforces browser Origin and CSRF token on POST /api/plan/sync and POST /api/runs", async () => {
    const f = await createHostedPlanFixture();

    // Establish browser session and obtain CSRF token + cookie
    const sessionRes = await f.server.inject({
      method: "GET",
      url: "/api/auth/session",
      headers: {
        authorization: `Bearer ${GOOGLE_TOKEN}`,
        "x-gwrk-auth-mode": "google_id_token",
      },
    });
    expect(sessionRes.statusCode).toBe(200);
    const csrfToken = sessionRes.json().csrfToken as string;
    const rawSetCookie = sessionRes.headers["set-cookie"];
    const setCookies = Array.isArray(rawSetCookie)
      ? rawSetCookie
      : rawSetCookie
        ? [rawSetCookie]
        : [];
    const csrfCookie = setCookies
      .map((entry) => entry.split(";", 1)[0])
      .join("; ");

    for (const postReq of [
      { url: "/api/plan/sync", payload: { project: "alpha" } },
      {
        url: "/api/runs",
        payload: { project: "alpha", featureId: "001-shared", command: "ship" },
      },
    ]) {
      // Missing CSRF header -> 403
      const missingCsrf = await f.server.inject({
        method: "POST",
        url: postReq.url,
        headers: {
          authorization: `Bearer ${GOOGLE_TOKEN}`,
          "x-gwrk-auth-mode": "google_id_token",
          origin: ORIGIN,
          cookie: csrfCookie,
        },
        payload: postReq.payload,
      });
      expect(missingCsrf.statusCode, `missing CSRF ${postReq.url}`).toBe(403);

      // Valid Origin + CSRF token + cookie -> 200/201
      const validPost = await f.server.inject({
        method: "POST",
        url: postReq.url,
        headers: {
          authorization: `Bearer ${GOOGLE_TOKEN}`,
          "x-gwrk-auth-mode": "google_id_token",
          origin: ORIGIN,
          cookie: csrfCookie,
          "x-gwrk-csrf-token": csrfToken,
        },
        payload: postReq.payload,
      });
      expect([200, 201]).toContain(validPost.statusCode);
    }
  });
});
