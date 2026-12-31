/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computeProjectId } from "../domain/project-id.js";
import type {
  EnrolledProject,
  SlackFeatureThread,
} from "../domain/project-registry.js";
import type { ProjectRegistryPort } from "../ports/store-port.js";
import type { VcsPort } from "../ports/vcs-port.js";
import type { GwrkConfig } from "../utils/config.js";
import { githubWebhookPlugin } from "./github.js";

const {
  harvestFeatureMock,
  syncTrunkForHarvestMock,
  syncTrunkForHarvestAsyncMock,
  upsertIssueMock,
  updateIssueMock,
  notifyIssueOpenedMock,
} = vi.hoisted(() => ({
  harvestFeatureMock: vi.fn().mockResolvedValue(undefined),
  syncTrunkForHarvestMock: vi.fn(),
  syncTrunkForHarvestAsyncMock: vi.fn().mockResolvedValue({
    status: "already_current",
    commit: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    syncedAt: "2026-12-31T00:00:00.000Z",
  }),
  upsertIssueMock: vi.fn(),
  updateIssueMock: vi.fn(),
  notifyIssueOpenedMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../engine/harvest.js", () => ({
  harvestFeature: harvestFeatureMock,
}));

vi.mock("../utils/git.js", async () => {
  const actual =
    await vi.importActual<typeof import("../utils/git.js")>("../utils/git.js");
  return {
    ...actual,
    syncTrunkForHarvest: syncTrunkForHarvestMock,
    syncTrunkForHarvestAsync: syncTrunkForHarvestAsyncMock,
  };
});

vi.mock("../db/issues.js", () => ({
  upsertIssue: upsertIssueMock,
  updateIssue: updateIssueMock,
}));

vi.mock("../engine/issues.js", async () => {
  const actual = await vi.importActual<typeof import("../engine/issues.js")>(
    "../engine/issues.js",
  );
  return {
    ...actual,
    notifyIssueOpened: notifyIssueOpenedMock,
  };
});

const FIXTURE_SECRET = "synthetic-webhook-secret";

const mockConfig = {
  server: { githubWebhookSecret: FIXTURE_SECRET },
} as GwrkConfig;

const enrolledProject: EnrolledProject = {
  projectId: "proj-custom",
  slug: "custom",
  name: "Custom Repo",
  repoSlug: "org/custom-repo",
  trunkBranch: "release",
  localRoot: "/repos/custom-repo",
  mirrorPath: "/mirrors/custom-repo",
  runnerPolicy: { allowedKinds: ["local", "hosted"] },
  slack: {
    workspaceId: "W-CUSTOM",
    channelId: "C-CUSTOM",
    opsChannelId: "C-CUSTOM-OPS",
    sharedChannel: false,
  },
  legacyProjectIds: [],
  createdAt: "2026-11-18T00:00:00.000Z",
  updatedAt: "2026-11-18T00:00:00.000Z",
};

function makeRegistry(
  projects: EnrolledProject[],
  threads: Record<string, SlackFeatureThread> = {},
): ProjectRegistryPort {
  return {
    enrollProject: (p) => p,
    getProject: (id) =>
      projects.find((p) => p.projectId === id || p.slug === id) ?? null,
    findByRepoSlug: (slug) => projects.find((p) => p.repoSlug === slug) ?? null,
    findByLocalRoot: (root) =>
      projects.find((p) => p.localRoot === root) ?? null,
    listBySlackChannel: () => [],
    listProjects: () => projects,
    setRoleBinding: () => {},
    listRoleBindings: () => [],
    getFeatureThread: (projectId, featureId) =>
      threads[`${projectId}:${featureId}`] ?? null,
    bindFeatureThread: (t) => t,
    getActionReceipt: () => null,
    claimActionReceipt: () => true,
    completeActionReceipt: () => true,
    close: () => {},
  };
}

function postSignedWebhook(
  server: ReturnType<typeof fastify>,
  request: {
    method: "POST";
    url: string;
    headers: Record<string, string>;
    payload: unknown;
  },
) {
  const payload = JSON.stringify(request.payload) ?? "null";
  const signature = `sha256=${createHmac("sha256", FIXTURE_SECRET).update(payload).digest("hex")}`;
  return server.inject({
    ...request,
    payload,
    headers: {
      "content-type": "application/json",
      ...request.headers,
      "x-hub-signature-256":
        request.headers["x-hub-signature-256"] ?? signature,
    },
  });
}

describe("FR-H01/FR-H09/TC-H01: Webhook Handler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { label: "absent", secret: undefined },
    { label: "empty", secret: "" },
    { label: "whitespace", secret: "   " },
  ])(
    "TR-002 security regression: disables legacy $label-secret webhook effects",
    async ({ secret }) => {
      const server = fastify();
      const payload = {
        action: "opened",
        repository: { full_name: "org/alpha" },
        issue: {
          number: 15,
          title: "[049-durable] Fix routing",
          body: "details",
          state: "open",
          html_url: "https://github.com/org/alpha/issues/15",
          labels: [{ name: "feature:049-durable" }],
        },
      };
      try {
        await githubWebhookPlugin(server, {
          config: { server: { githubWebhookSecret: secret } } as GwrkConfig,
          projectRoot: "/test",
        });
        const response = await server.inject({
          method: "POST",
          url: "/webhook/github",
          headers: {
            "x-github-event": "issues",
            ...(secret
              ? {
                  "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex")}`,
                }
              : {}),
          },
          payload,
        });
        expect.soft(response.statusCode).toBe(401);
        expect.soft(upsertIssueMock).not.toHaveBeenCalled();
        expect.soft(notifyIssueOpenedMock).not.toHaveBeenCalled();
        expect.soft(harvestFeatureMock).not.toHaveBeenCalled();
      } finally {
        await server.close();
      }
    },
  );

  it("US-H01: Valid PR merge webhook triggers harvest", async () => {
    const server = fastify();
    await githubWebhookPlugin(server, {
      config: mockConfig,
      projectRoot: "/test",
    });

    const payload = {
      action: "closed",
      pull_request: {
        number: 42,
        merged: true,
        merged_at: "2026-04-01T09:15:00Z",
        merge_commit_sha: "abc1234567890",
        head: { ref: "feat/011-harvest" },
        base: { ref: "develop" },
      },
    };

    const response = await postSignedWebhook(server, {
      method: "POST",
      url: "/webhook/github",
      headers: {
        "x-github-event": "pull_request",
      },
      payload,
    });

    expect(response.statusCode).toBe(200);
  });

  it("FR-H01/TC-H01: sandbox PRs ignored by harvest", async () => {
    const server = fastify();
    await githubWebhookPlugin(server, {
      config: mockConfig,
      projectRoot: "/test",
    });

    const payload = {
      action: "closed",
      pull_request: {
        merged: true,
        head: { ref: "task/sandbox-1" },
        base: { ref: "feat/some-feature" },
      },
    };

    const response = await postSignedWebhook(server, {
      method: "POST",
      url: "/webhook/github",
      headers: { "x-github-event": "pull_request" },
      payload,
    });

    expect(response.statusCode).toBe(200);
    expect(harvestFeatureMock).not.toHaveBeenCalled();
  });

  it("FR-H09: only triggers for base=develop or base=main", async () => {
    const server = fastify();
    await githubWebhookPlugin(server, {
      config: mockConfig,
      projectRoot: "/test",
    });

    const payload = {
      action: "closed",
      pull_request: {
        merged: true,
        head: { ref: "feat/some-feature" },
        base: { ref: "other-branch" },
      },
    };

    const response = await postSignedWebhook(server, {
      method: "POST",
      url: "/webhook/github",
      headers: { "x-github-event": "pull_request" },
      payload,
    });

    expect(response.statusCode).toBe(200);
    expect(harvestFeatureMock).not.toHaveBeenCalled();
  });

  it("TC-H03: should return 401 if HMAC signature is invalid", async () => {
    const server = fastify();
    const configWithSecret = {
      server: { githubWebhookSecret: "mock_secret" },
    } as GwrkConfig;
    await githubWebhookPlugin(server, {
      config: configWithSecret,
      projectRoot: "/test",
    });

    const payload = {
      action: "closed",
      pull_request: { merged: true },
    };

    const response = await postSignedWebhook(server, {
      method: "POST",
      url: "/webhook/github",
      headers: {
        "x-github-event": "pull_request",
        "x-hub-signature-256": "sha256=invalid-signature",
      },
      payload,
    });

    expect(response.statusCode).toBe(401);
  });

  it("T033: fails closed for unenrolled repositories when registry is provided", async () => {
    const registry = makeRegistry([enrolledProject]);
    const vcs = {
      resolvePullRequestUrl: vi.fn(),
    } as unknown as VcsPort;

    const server = fastify();
    await githubWebhookPlugin(server, {
      config: mockConfig,
      projectRoot: "/test",
      registry,
      vcs,
    });

    const prResponse = await postSignedWebhook(server, {
      method: "POST",
      url: "/webhook/github",
      headers: { "x-github-event": "pull_request" },
      payload: {
        action: "closed",
        repository: { full_name: "org/unenrolled" },
        pull_request: {
          number: 99,
          merged: true,
          head: { ref: "feat/048-shared-phase-01" },
          base: { ref: "main" },
        },
      },
    });

    expect(prResponse.statusCode).toBe(200);
    expect(prResponse.json()).toEqual({
      status: "ignored",
      reason: "unenrolled_repository",
    });
    expect(vcs.resolvePullRequestUrl).not.toHaveBeenCalled();
    expect(harvestFeatureMock).not.toHaveBeenCalled();

    const issueResponse = await postSignedWebhook(server, {
      method: "POST",
      url: "/webhook/github",
      headers: { "x-github-event": "issues" },
      payload: {
        action: "opened",
        repository: { full_name: "org/unenrolled" },
        issue: {
          number: 7,
          title: "[048-shared] Bug",
          body: "desc",
          state: "open",
          html_url: "https://github.com/org/unenrolled/issues/7",
          created_at: "2026-11-18T00:00:00Z",
          user: { login: "alice" },
          labels: [{ name: "feature:048-shared" }],
        },
      },
    });

    expect(issueResponse.statusCode).toBe(200);
    expect(issueResponse.json()).toEqual({
      status: "ignored",
      reason: "unenrolled_repository",
    });
    expect(upsertIssueMock).not.toHaveBeenCalled();
  });

  it("T033: validates baseRef against enrolled trunkBranch, verifies PR via VcsPort, and attaches projectId and thread recipient", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-gh-custom-"));
    const customDir = path.join(tmpBase, "custom-repo");
    fs.mkdirSync(customDir, { recursive: true });
    try {
      execFileSync("git", ["init"], { cwd: customDir, stdio: "ignore" });
      execFileSync(
        "git",
        ["remote", "add", "origin", "https://github.com/org/custom-repo.git"],
        { cwd: customDir, stdio: "ignore" },
      );
      const canonicalCustomDir = fs.realpathSync(customDir);
      const verifiedProject: EnrolledProject = {
        ...enrolledProject,
        projectId: computeProjectId({
          projectRoot: canonicalCustomDir,
          remoteOriginUrl: "https://github.com/org/custom-repo.git",
        }),
        localRoot: canonicalCustomDir,
        mirrorPath: null,
      };
      const storedThread: SlackFeatureThread = {
        projectId: verifiedProject.projectId,
        featureId: "048-shared",
        workspaceId: "W-CUSTOM",
        channelId: "C-CUSTOM",
        rootTs: "1700000123.000456",
        updatedAt: "2026-11-18T01:00:00.000Z",
      };
      const registry = makeRegistry([verifiedProject], {
        [`${verifiedProject.projectId}:048-shared`]: storedThread,
      });
      const vcs = {
        resolvePullRequestUrl: vi
          .fn()
          .mockResolvedValue("https://github.com/org/custom-repo/pull/88"),
      } as unknown as VcsPort;

      const server = fastify();
      await githubWebhookPlugin(server, {
        config: mockConfig,
        projectRoot: "/fallback",
        registry,
        vcs,
      });

      // 'develop' does NOT match enrolled trunkBranch 'release' -> ignored
      const wrongTrunkRes = await postSignedWebhook(server, {
        method: "POST",
        url: "/webhook/github",
        headers: { "x-github-event": "pull_request" },
        payload: {
          action: "closed",
          repository: { full_name: "org/custom-repo" },
          pull_request: {
            number: 88,
            merged: true,
            head: { ref: "feat/048-shared-phase-01" },
            base: { ref: "develop" },
          },
        },
      });
      expect(wrongTrunkRes.json()).toEqual({
        status: "ignored",
        reason: "not_trunk_target",
      });
      expect(harvestFeatureMock).not.toHaveBeenCalled();

      // 'release' matches enrolled trunkBranch -> resolves via VcsPort and harvests in enrolled checkout
      const res = await postSignedWebhook(server, {
        method: "POST",
        url: "/webhook/github",
        headers: { "x-github-event": "pull_request" },
        payload: {
          action: "closed",
          repository: { full_name: "org/custom-repo" },
          pull_request: {
            number: 88,
            merged: true,
            html_url: "https://unverified.invalid/pull/88",
            merged_at: "2026-11-18T02:00:00Z",
            merge_commit_sha: "deadbeef",
            merged_by: { login: "alice" },
            head: { ref: "feat/048-shared-phase-01" },
            base: { ref: "release" },
          },
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        status: "accepted",
        featureId: "048-shared",
        phaseId: "phase-01",
      });
      expect(vcs.resolvePullRequestUrl).toHaveBeenCalledWith(
        canonicalCustomDir,
        {
          prNumber: 88,
          headBranch: "feat/048-shared-phase-01",
          expectedRepository: "github.com/org/custom-repo",
        },
      );
      expect(syncTrunkForHarvestAsyncMock).toHaveBeenCalledWith(
        canonicalCustomDir,
        "release",
        undefined,
      );
      expect(harvestFeatureMock).toHaveBeenCalledWith(
        canonicalCustomDir,
        expect.objectContaining({
          projectId: verifiedProject.projectId,
          featureId: "048-shared",
          phaseId: "phase-01",
          prNumber: 88,
          prUrl: "https://github.com/org/custom-repo/pull/88",
          recipient: {
            projectId: verifiedProject.projectId,
            surface: "slack",
            workspaceId: "W-CUSTOM",
            channelId: "C-CUSTOM",
            threadTs: "1700000123.000456",
          },
        }),
        expect.objectContaining({ projectId: expect.any(String) }),
        undefined,
      );
      await server.close();
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("T033: scopes issue upsert, notification, and closure to enrolled projectId", async () => {
    const registry = makeRegistry([enrolledProject]);
    const server = fastify();
    await githubWebhookPlugin(server, {
      config: mockConfig,
      projectRoot: "/fallback",
      registry,
    });

    const opened = await postSignedWebhook(server, {
      method: "POST",
      url: "/webhook/github",
      headers: { "x-github-event": "issues" },
      payload: {
        action: "opened",
        repository: { full_name: "org/custom-repo" },
        issue: {
          number: 15,
          title: "[048-shared] Fix routing",
          body: "details",
          state: "open",
          html_url: "https://github.com/org/custom-repo/issues/15",
          created_at: "2026-11-18T00:00:00Z",
          user: { login: "alice" },
          labels: [{ name: "feature:048-shared" }],
        },
      },
    });

    expect(opened.statusCode).toBe(200);
    expect(upsertIssueMock).toHaveBeenCalledWith(
      expect.objectContaining({
        issue_number: 15,
        feature_id: "048-shared",
      }),
      "proj-custom",
      undefined,
    );
    expect(notifyIssueOpenedMock).toHaveBeenCalledWith(
      expect.objectContaining({
        issue_number: 15,
        feature_id: "048-shared",
      }),
      expect.objectContaining({
        notify: expect.any(Function),
      }),
    );

    const closed = await postSignedWebhook(server, {
      method: "POST",
      url: "/webhook/github",
      headers: { "x-github-event": "issues" },
      payload: {
        action: "closed",
        repository: { full_name: "org/custom-repo" },
        issue: {
          number: 15,
          title: "[048-shared] Fix routing",
          body: "details",
          state: "closed",
          html_url: "https://github.com/org/custom-repo/issues/15",
          created_at: "2026-11-18T00:00:00Z",
          closed_at: "2026-11-18T03:00:00Z",
          user: { login: "alice" },
          labels: [{ name: "feature:048-shared" }],
        },
      },
    });

    expect(closed.statusCode).toBe(200);
    expect(updateIssueMock).toHaveBeenCalledWith(
      15,
      "proj-custom",
      expect.objectContaining({
        state: "closed",
        closed_at: "2026-11-18T03:00:00Z",
      }),
      undefined,
    );
    await server.close();
  });

  it("T033 regression: fails closed when enrolled checkout is replaced by another repo and normalizes expectedRepository to host/owner/repo", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-gh-reg-"));
    const alphaDir = path.join(tmpBase, "alpha");
    fs.mkdirSync(alphaDir, { recursive: true });
    try {
      execFileSync("git", ["init"], { cwd: alphaDir, stdio: "ignore" });
      // Checkout at alphaDir actually points to org/beta instead of org/alpha
      execFileSync(
        "git",
        ["remote", "add", "origin", "https://github.com/org/beta.git"],
        { cwd: alphaDir, stdio: "ignore" },
      );

      const alphaProject: EnrolledProject = {
        ...enrolledProject,
        projectId: computeProjectId({
          projectRoot: alphaDir,
          remoteOriginUrl: "https://github.com/org/alpha.git",
        }),
        slug: "alpha",
        repoSlug: "org/alpha",
        trunkBranch: "main",
        localRoot: alphaDir,
        mirrorPath: null,
      };
      const registry = makeRegistry([alphaProject]);
      const vcs = {
        resolvePullRequestUrl: vi
          .fn()
          .mockResolvedValue("https://github.com/org/alpha/pull/50"),
      } as unknown as VcsPort;

      const server = fastify();
      await githubWebhookPlugin(server, {
        config: mockConfig,
        projectRoot: "/fallback",
        registry,
        vcs,
      });

      const replacedRes = await postSignedWebhook(server, {
        method: "POST",
        url: "/webhook/github",
        headers: { "x-github-event": "pull_request" },
        payload: {
          action: "closed",
          repository: { full_name: "org/alpha" },
          pull_request: {
            number: 50,
            merged: true,
            head: { ref: "feat/048-shared-phase-01" },
            base: { ref: "main" },
          },
        },
      });

      expect(replacedRes.statusCode).toBe(200);
      expect(replacedRes.json()).toMatchObject({
        status: "ignored",
        reason: "unverified_checkout",
      });
      expect(vcs.resolvePullRequestUrl).not.toHaveBeenCalled();
      expect(syncTrunkForHarvestAsyncMock).not.toHaveBeenCalled();
      expect(harvestFeatureMock).not.toHaveBeenCalled();

      // Restore Alpha's real origin and verify expectedRepository carries github.com/ prefix
      execFileSync(
        "git",
        ["remote", "set-url", "origin", "https://github.com/org/alpha.git"],
        { cwd: alphaDir, stdio: "ignore" },
      );

      const validRes = await postSignedWebhook(server, {
        method: "POST",
        url: "/webhook/github",
        headers: { "x-github-event": "pull_request" },
        payload: {
          action: "closed",
          repository: { full_name: "org/alpha" },
          pull_request: {
            number: 50,
            merged: true,
            head: { ref: "feat/048-shared-phase-01" },
            base: { ref: "main" },
          },
        },
      });

      expect(validRes.statusCode).toBe(200);
      expect(vcs.resolvePullRequestUrl).toHaveBeenCalledWith(
        fs.realpathSync(alphaDir),
        expect.objectContaining({
          prNumber: 50,
          headBranch: "feat/048-shared-phase-01",
          expectedRepository: "github.com/org/alpha",
        }),
      );
      await server.close();
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("reports trunk sync failure on push webhook instead of accepted and scopes gitEnv to checkoutPath (#378)", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-push-fail-"));
    try {
      const targetDir = path.join(tmpBase, "daybook");
      fs.mkdirSync(path.join(targetDir, "specs"), { recursive: true });
      execFileSync("git", ["init", "--quiet", "--initial-branch=develop"], {
        cwd: targetDir,
      });
      execFileSync(
        "git",
        [
          "remote",
          "add",
          "origin",
          "https://github.com/wisecodeai/daybook.git",
        ],
        { cwd: targetDir },
      );
      const canonicalDir = fs.realpathSync(targetDir);
      const project: EnrolledProject = {
        ...enrolledProject,
        projectId: computeProjectId({
          projectRoot: targetDir,
          remoteOriginUrl: "https://github.com/wisecodeai/daybook.git",
        }),
        slug: "daybook",
        repoSlug: "wisecodeai/daybook",
        trunkBranch: "develop",
        localRoot: targetDir,
        mirrorPath: null,
      };
      const registry = makeRegistry([project]);
      const gitEnv = vi.fn((repoPath?: string) => ({
        SCOPED_REPO: repoPath ?? "missing",
      }));
      syncTrunkForHarvestAsyncMock.mockResolvedValueOnce({
        status: "failed",
        reason: "fetch_failed",
        message: "fatal: Authentication failed",
        commit: "2620080989d8948e5b778ce4bb398eb603f0ac86",
      });

      const server = fastify();
      await githubWebhookPlugin(server, {
        config: mockConfig,
        projectRoot: "/server/gwrk",
        registry,
        gitEnv,
      });

      const res = await postSignedWebhook(server, {
        method: "POST",
        url: "/webhook/github",
        headers: { "x-github-event": "push" },
        payload: {
          ref: "refs/heads/develop",
          after: "df2aeb251ca4bc3609bb77f78c21b62cb4e90f2b",
          repository: { full_name: "wisecodeai/daybook" },
        },
      });

      expect(res.statusCode).toBe(502);
      expect(res.json()).toMatchObject({
        status: "sync_failed",
        reason: "fetch_failed",
        branch: "develop",
        commit: "2620080989d8948e5b778ce4bb398eb603f0ac86",
      });
      expect(gitEnv).toHaveBeenCalledWith(canonicalDir);
      expect(syncTrunkForHarvestAsyncMock).toHaveBeenCalledWith(
        canonicalDir,
        "develop",
        { SCOPED_REPO: canonicalDir },
      );

      syncTrunkForHarvestAsyncMock.mockResolvedValueOnce({
        status: "already_current",
        commit: "2620080989d8948e5b778ce4bb398eb603f0ac86",
        syncedAt: "2026-12-31T19:00:00.000Z",
      });
      const mismatchRes = await postSignedWebhook(server, {
        method: "POST",
        url: "/webhook/github",
        headers: { "x-github-event": "push" },
        payload: {
          ref: "refs/heads/develop",
          after: "df2aeb251ca4bc3609bb77f78c21b62cb4e90f2b",
          repository: { full_name: "wisecodeai/daybook" },
        },
      });
      expect(mismatchRes.statusCode).toBe(409);
      expect(mismatchRes.json()).toMatchObject({
        status: "sync_failed",
        reason: "head_mismatch",
        expectedAfter: "df2aeb251ca4bc3609bb77f78c21b62cb4e90f2b",
        commit: "2620080989d8948e5b778ce4bb398eb603f0ac86",
      });

      await server.close();
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
