/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createServerFixture } from "../../../tests/helpers/server-fixture.js";
import type {
  EnrolledProject,
  ProjectRoleBinding,
  SlackFeatureThread,
} from "../../domain/project-registry.js";
import { evaluateSlackAction } from "../../domain/slack-routing.js";
import type { ProjectRegistryPort } from "../../ports/store-port.js";
import * as slackNotify from "../slack-notify.js";
import { notifyRoutes } from "./notify.js";

vi.mock("../slack-notify.js", () => ({ notifySlack: vi.fn() }));

const alphaHostedProject: EnrolledProject = {
  projectId: "proj-alpha",
  slug: "alpha",
  name: "Alpha",
  repoSlug: "org/alpha",
  trunkBranch: "main",
  localRoot: "/repos/alpha",
  mirrorPath: "/mirrors/alpha",
  runnerPolicy: { allowedKinds: ["local", "hosted"] },
  slack: {
    workspaceId: "W-ALPHA",
    channelId: "C-ALPHA",
    opsChannelId: "C-ALPHA-OPS",
    sharedChannel: false,
  },
  legacyProjectIds: [],
  createdAt: "2026-11-18T00:00:00.000Z",
  updatedAt: "2026-11-18T00:00:00.000Z",
};

const betaLocalOnlyProject: EnrolledProject = {
  projectId: "proj-beta",
  slug: "beta",
  name: "Beta",
  repoSlug: "org/beta",
  trunkBranch: "develop",
  localRoot: "/repos/beta",
  mirrorPath: null,
  runnerPolicy: { allowedKinds: ["local"] },
  slack: {
    workspaceId: "W-BETA",
    channelId: "C-BETA",
    opsChannelId: "C-BETA-OPS",
    sharedChannel: false,
  },
  legacyProjectIds: [],
  createdAt: "2026-11-18T00:00:00.000Z",
  updatedAt: "2026-11-18T00:00:00.000Z",
};

function makeRegistry(
  projects: EnrolledProject[],
  roles: ProjectRoleBinding[] = [],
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
    listRoleBindings: (projectId) =>
      roles.filter((r) => r.projectId === projectId),
    getFeatureThread: (projectId, featureId) =>
      threads[`${projectId}:${featureId}`] ?? null,
    bindFeatureThread: (t) => t,
    getActionReceipt: () => null,
    claimActionReceipt: () => true,
    completeActionReceipt: () => true,
    close: () => {},
  };
}

describe("notify routes (FR-003, FR-005, FR-007, TR-018)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("US-003, US-007: should post a notification via POST /api/notify", async () => {
    const fixture = await createServerFixture("routes", { routes: ["notify"] });
    const server = fixture.app;
    try {
      const spy = vi.mocked(slackNotify.notifySlack);

      const response = await server.inject({
        method: "POST",
        url: "/api/notify",
        payload: {
          type: "phase_start",
          feature: "test-feature",
          phase: "phase-1",
          backend: "gemini",
          branch: "main",
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true });
      expect(spy).toHaveBeenCalled();

      const callArgs = spy.mock.calls[0];
      expect(callArgs[0].text).toContain(
        "Phase phase-1 started for test-feature",
      );
      expect(callArgs[1]?.type).toBe("phase_start");
    } finally {
      await fixture.close();
    }
  });

  it("aborts and drains scoped notification delivery before fixture removal", async () => {
    const fixture = await createServerFixture("routes", { routes: ["notify"] });
    let signal: AbortSignal | undefined;
    let timeout: number | undefined;
    let settled = false;
    let release: (() => void) | undefined;
    vi.mocked(slackNotify.notifySlack).mockImplementationOnce(
      async (_message, _event, options) => {
        signal = options?.signal;
        timeout = options?.transportTimeoutMs;
        await new Promise<void>((resolve) => {
          release = resolve;
          signal?.addEventListener(
            "abort",
            () => {
              settled = true;
              resolve();
            },
            { once: true },
          );
        });
      },
    );
    const request = fixture.app.inject({
      method: "POST",
      url: "/api/notify",
      payload: { type: "phase_start", feature: "shutdown-probe" },
    });
    const response = Promise.resolve(request);
    try {
      await vi.waitFor(() =>
        expect(slackNotify.notifySlack).toHaveBeenCalled(),
      );
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(timeout).toBeGreaterThan(0);
      const closing = fixture.close();
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
      await closing;
      expect(settled).toBe(true);
      await response;
    } finally {
      release?.();
      await response;
      await fixture.close();
    }
  });

  it("FR-003, US-003: should return 400 for missing required fields", async () => {
    const fixture = await createServerFixture("routes", { routes: ["notify"] });
    const server = fixture.app;
    try {
      const response = await server.inject({
        method: "POST",
        url: "/api/notify",
        payload: {
          type: "phase_start",
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().ok).toBe(false);
    } finally {
      await fixture.close();
    }
  });

  it("returns 500 when notification delivery fails", async () => {
    const fixture = await createServerFixture("routes", { routes: ["notify"] });
    vi.mocked(slackNotify.notifySlack).mockRejectedValueOnce(
      new Error("fixture failure"),
    );
    try {
      const response = await fixture.app.inject({
        method: "POST",
        url: "/api/notify",
        payload: { type: "phase_start", feature: "test-feature" },
      });

      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({
        ok: false,
        error: "Failed to dispatch notification: fixture failure",
      });
    } finally {
      await fixture.close();
    }
  });

  it("FR-004, US-004: should handle opsOnly flag", async () => {
    const fixture = await createServerFixture("routes", { routes: ["notify"] });
    const server = fixture.app;
    try {
      const spy = vi.mocked(slackNotify.notifySlack);

      await server.inject({
        method: "POST",
        url: "/api/notify",
        payload: {
          type: "phase_start",
          feature: "test-feature",
          opsOnly: true,
        },
      });

      expect(spy).toHaveBeenCalled();
      expect(spy.mock.calls[0][2]?.opsOnly).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it("FR-016: should handle define_spec_ready notification", async () => {
    const fixture = await createServerFixture("routes", { routes: ["notify"] });
    const server = fixture.app;
    try {
      const spy = vi.mocked(slackNotify.notifySlack);

      await server.inject({
        method: "POST",
        url: "/api/notify",
        payload: {
          type: "define_spec_ready",
          feature: "003-slack",
          specPath: "specs/003-slack/spec.md",
        },
      });

      expect(spy).toHaveBeenCalled();
      const callArgs = spy.mock.calls[0];
      expect(callArgs[0].text).toContain("Spec Ready");
      expect(callArgs[0].text).toContain("003-slack");
    } finally {
      await fixture.close();
    }
  });

  it("FR-016: should handle define_plan_ready notification", async () => {
    const fixture = await createServerFixture("routes", { routes: ["notify"] });
    const server = fixture.app;
    try {
      const spy = vi.mocked(slackNotify.notifySlack);

      await server.inject({
        method: "POST",
        url: "/api/notify",
        payload: {
          type: "define_plan_ready",
          feature: "003-slack",
          planPath: "specs/003-slack/plan.md",
          phaseCount: 5,
        },
      });
      expect(spy.mock.calls[0][0].text).toContain("Plan Ready");
      expect(spy.mock.calls[0][0].text).toContain("5 phases");
    } finally {
      await fixture.close();
    }
  });

  it("TR-018: keeps done_done on the feature thread by default and uses opsOnly only when explicitly set", async () => {
    const fixture = await createServerFixture("routes", { routes: ["notify"] });
    const server = fixture.app;
    try {
      const spy = vi.spyOn(slackNotify, "notifySlack");

      const defaultRes = await server.inject({
        method: "POST",
        url: "/api/notify",
        payload: {
          type: "done_done",
          feature: "003-slack",
        },
      });
      expect(defaultRes.statusCode).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][2]?.opsOnly).toBe(false);

      const opsRes = await server.inject({
        method: "POST",
        url: "/api/notify",
        payload: {
          type: "done_done",
          feature: "003-slack",
          opsOnly: true,
        },
      });
      expect(opsRes.statusCode).toBe(200);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy.mock.calls[1][2]?.opsOnly).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it("TR-005: should route pulse to ops channel", async () => {
    const fixture = await createServerFixture("routes", { routes: ["notify"] });
    const server = fixture.app;
    try {
      const spy = vi.mocked(slackNotify.notifySlack);

      await server.inject({
        method: "POST",
        url: "/api/notify",
        payload: {
          type: "pulse",
          feature: "003-slack",
          pulseReport: {
            generatedAt: new Date().toISOString(),
            repositories: [],
            specProgress: { totalSpecs: 10, totalPlans: 5 },
          },
        },
      });

      expect(spy).toHaveBeenCalled();
      expect(spy.mock.calls[0][2]?.opsOnly).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("TR-018: denies unauthenticated hosted calls (ignoring spoofed x-forwarded-* headers) and insufficient roles or disallowed runners", async () => {
    const registry = makeRegistry(
      [alphaHostedProject, betaLocalOnlyProject],
      [
        {
          projectId: "proj-alpha",
          principalType: "google_sub",
          principalId: "iss:viewer",
          role: "viewer",
        },
        {
          projectId: "proj-beta",
          principalType: "google_sub",
          principalId: "iss:operator",
          role: "operator",
        },
      ],
    );

    const server = fastify();
    await notifyRoutes(server, {
      registry,
      transport: "hosted",
      resolvePrincipal: (req) => {
        const verified = req.headers["x-verified-test-sub"];
        return typeof verified === "string"
          ? { principalType: "google_sub", principalId: verified }
          : undefined;
      },
    });
    try {
      const spy = vi.spyOn(slackNotify, "notifySlack");

      // Missing verified principal even with spoofed forwarded headers -> 401
      const unauth = await server.inject({
        method: "POST",
        url: "/api/notify",
        headers: {
          "x-forwarded-user": "iss:operator",
          "x-forwarded-email": "admin@example.com",
          "x-forwarded-for": "127.0.0.1",
        },
        payload: {
          type: "done_done",
          feature: "048-shared",
          projectId: "proj-alpha",
        },
      });
      expect(unauth.statusCode).toBe(401);
      expect(unauth.json().code).toBe("REMOTE_AUTH_REQUIRED");

      // Viewer role lacks 'operate' permission -> 403
      const insufficient = await server.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:viewer" },
        payload: {
          type: "done_done",
          feature: "048-shared",
          projectId: "proj-alpha",
        },
      });
      expect(insufficient.statusCode).toBe(403);
      expect(insufficient.json().code).toBe("INSUFFICIENT_ROLE");

      // Local-only project rejects hosted runner -> 403
      const runnerBlocked = await server.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:operator" },
        payload: {
          type: "done_done",
          feature: "048-shared",
          projectId: "proj-beta",
        },
      });
      expect(runnerBlocked.statusCode).toBe(403);
      expect(runnerBlocked.json().code).toBe("RUNNER_NOT_ALLOWED");

      // Unknown project -> 404
      const unknown = await server.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:operator" },
        payload: {
          type: "done_done",
          feature: "048-shared",
          projectId: "proj-missing",
        },
      });
      expect(unknown.statusCode).toBe(404);
      expect(unknown.json().code).toBe("UNKNOWN_PROJECT");

      expect(spy).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("TR-018: accepts authorized hosted and trusted_local notifications and forwards projectId, recipient, and registry to notifySlack", async () => {
    const thread: SlackFeatureThread = {
      projectId: "proj-alpha",
      featureId: "048-shared",
      workspaceId: "W-ALPHA",
      channelId: "C-ALPHA",
      rootTs: "1700000100.000200",
      updatedAt: "2026-11-18T00:00:00.000Z",
    };
    const registry = makeRegistry(
      [alphaHostedProject],
      [
        {
          projectId: "proj-alpha",
          principalType: "google_sub",
          principalId: "iss:operator",
          role: "operator",
        },
      ],
      { "proj-alpha:048-shared": thread },
    );

    const hostedServer = fastify();
    await notifyRoutes(hostedServer, {
      registry,
      transport: "hosted",
      resolvePrincipal: (req) => {
        const verified = req.headers["x-verified-test-sub"];
        return typeof verified === "string"
          ? { principalType: "google_sub", principalId: verified }
          : undefined;
      },
    });
    const localServer = fastify();
    await notifyRoutes(localServer, {
      registry,
      transport: "trusted_local",
      localDefaultProjectId: "proj-alpha",
    });

    try {
      const spy = vi.spyOn(slackNotify, "notifySlack");

      const hostedRes = await hostedServer.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:operator" },
        payload: {
          type: "done_done",
          feature: "048-shared",
          projectId: "proj-alpha",
        },
      });
      expect(hostedRes.statusCode).toBe(200);
      expect(spy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          type: "done_done",
          feature: "048-shared",
          opsOnly: false,
          projectId: "proj-alpha",
          recipient: expect.objectContaining({
            projectId: "proj-alpha",
            surface: "slack",
            workspaceId: "W-ALPHA",
            channelId: "C-ALPHA",
            threadTs: "1700000100.000200",
          }),
        }),
        expect.objectContaining({
          opsOnly: false,
          projectId: "proj-alpha",
          featureId: "048-shared",
          registry,
          recipient: expect.objectContaining({
            projectId: "proj-alpha",
            channelId: "C-ALPHA",
            threadTs: "1700000100.000200",
          }),
        }),
      );

      const localRes = await localServer.inject({
        method: "POST",
        url: "/api/notify",
        payload: {
          type: "phase_start",
          feature: "048-shared",
          phase: "phase-05",
        },
      });
      expect(localRes.statusCode).toBe(200);
      expect(spy).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          type: "phase_start",
          projectId: "proj-alpha",
        }),
        expect.objectContaining({
          projectId: "proj-alpha",
          featureId: "048-shared",
          registry,
        }),
      );
    } finally {
      await hostedServer.close();
      await localServer.close();
    }
  });

  it("TR-018 regression: rejects cross-channel, cross-workspace, and ops/feature channel-mismatched caller recipients", async () => {
    const registry = makeRegistry(
      [alphaHostedProject],
      [
        {
          projectId: "proj-alpha",
          principalType: "google_sub",
          principalId: "iss:operator",
          role: "operator",
        },
      ],
    );

    const hostedServer = fastify();
    await notifyRoutes(hostedServer, {
      registry,
      transport: "hosted",
      resolvePrincipal: (req) => {
        const verified = req.headers["x-verified-test-sub"];
        return typeof verified === "string"
          ? { principalType: "google_sub", principalId: verified }
          : undefined;
      },
    });

    try {
      const spy = vi.spyOn(slackNotify, "notifySlack");

      // Alpha operator attempting to hijack Beta's channel via recipient.channelId -> 403
      const crossChannel = await hostedServer.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:operator" },
        payload: {
          type: "done_done",
          feature: "048-shared",
          projectId: "proj-alpha",
          recipient: {
            projectId: "proj-alpha",
            surface: "slack",
            workspaceId: "W-ALPHA",
            channelId: "C-BETA",
            threadTs: "1700000999.000100",
          },
        },
      });
      expect(crossChannel.statusCode).toBe(403);
      expect(crossChannel.json().code).toBe("THREAD_PROJECT_MISMATCH");

      // Alpha operator attempting to target another workspace -> 403
      const crossWorkspace = await hostedServer.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:operator" },
        payload: {
          type: "done_done",
          feature: "048-shared",
          projectId: "proj-alpha",
          recipient: {
            projectId: "proj-alpha",
            surface: "slack",
            workspaceId: "W-OTHER",
            channelId: "C-ALPHA",
          },
        },
      });
      expect(crossWorkspace.statusCode).toBe(403);
      expect(crossWorkspace.json().code).toBe("THREAD_PROJECT_MISMATCH");

      // opsOnly notification targeting feature channel instead of opsChannelId -> 403
      const wrongOpsChannel = await hostedServer.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:operator" },
        payload: {
          type: "done_done",
          feature: "048-shared",
          projectId: "proj-alpha",
          opsOnly: true,
          recipient: {
            projectId: "proj-alpha",
            surface: "slack",
            workspaceId: "W-ALPHA",
            channelId: "C-ALPHA",
          },
        },
      });
      expect(wrongOpsChannel.statusCode).toBe(403);
      expect(wrongOpsChannel.json().code).toBe("THREAD_PROJECT_MISMATCH");

      // Conflicting payload.opsOnly vs recipient.opsOnly -> 403
      const conflictingOps = await hostedServer.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:operator" },
        payload: {
          type: "done_done",
          feature: "048-shared",
          projectId: "proj-alpha",
          opsOnly: false,
          recipient: {
            projectId: "proj-alpha",
            surface: "slack",
            workspaceId: "W-ALPHA",
            channelId: "C-ALPHA-OPS",
            opsOnly: true,
          },
        },
      });
      expect(conflictingOps.statusCode).toBe(403);
      expect(conflictingOps.json().code).toBe("THREAD_PROJECT_MISMATCH");

      expect(spy).not.toHaveBeenCalled();

      // Non-Slack recipient surface derives Slack recipient from project binding instead of forwarding non-Slack surface
      const nonSlackRecipient = await hostedServer.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:operator" },
        payload: {
          type: "done_done",
          feature: "048-shared",
          projectId: "proj-alpha",
          recipient: {
            projectId: "proj-alpha",
            surface: "http",
          },
        },
      });
      expect(nonSlackRecipient.statusCode).toBe(200);
      expect(spy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          projectId: "proj-alpha",
          recipient: expect.objectContaining({
            projectId: "proj-alpha",
            surface: "slack",
            workspaceId: "W-ALPHA",
            channelId: "C-ALPHA",
          }),
        }),
        expect.objectContaining({
          projectId: "proj-alpha",
          recipient: expect.objectContaining({
            projectId: "proj-alpha",
            surface: "slack",
            workspaceId: "W-ALPHA",
            channelId: "C-ALPHA",
          }),
        }),
      );
    } finally {
      await hostedServer.close();
    }
  });

  it("TR-018 UAT regression: stamps projectId, projectSlug, and rootTs on interactive notify cards so shared-channel clicks authorize", async () => {
    const sharedAlpha: EnrolledProject = {
      ...alphaHostedProject,
      slack: {
        workspaceId: "W-SHARED",
        channelId: "C-SHARED",
        opsChannelId: "C-ALPHA-OPS",
        sharedChannel: true,
      },
    };
    const sharedBeta: EnrolledProject = {
      ...betaLocalOnlyProject,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: {
        workspaceId: "W-SHARED",
        channelId: "C-SHARED",
        opsChannelId: "C-BETA-OPS",
        sharedChannel: true,
      },
    };
    const storedThread: SlackFeatureThread = {
      projectId: "proj-alpha",
      featureId: "048-shared",
      workspaceId: "W-SHARED",
      channelId: "C-SHARED",
      rootTs: "1700000100.000200",
      updatedAt: "2026-11-18T00:00:00.000Z",
    };
    const roles: ProjectRoleBinding[] = [
      {
        projectId: "proj-alpha",
        principalType: "google_sub",
        principalId: "iss:operator",
        role: "operator",
      },
      {
        projectId: "proj-alpha",
        principalType: "slack_user",
        principalId: "W-SHARED:U-MAINT",
        role: "maintainer",
      },
    ];
    const registry = makeRegistry([sharedAlpha, sharedBeta], roles, {
      "proj-alpha:048-shared": storedThread,
    });

    const server = fastify();
    await notifyRoutes(server, {
      registry,
      transport: "hosted",
      resolvePrincipal: (req) => {
        const verified = req.headers["x-verified-test-sub"];
        return typeof verified === "string"
          ? { principalType: "google_sub", principalId: verified }
          : undefined;
      },
    });

    try {
      const spy = vi.spyOn(slackNotify, "notifySlack");

      const specRes = await server.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:operator" },
        payload: {
          type: "define_spec_ready",
          projectId: "proj-alpha",
          feature: "048-shared",
          specPath: "specs/048-shared/spec.md",
        },
      });
      expect(specRes.statusCode).toBe(200);

      const planRes = await server.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:operator" },
        payload: {
          type: "define_plan_ready",
          projectId: "proj-alpha",
          feature: "048-shared",
          planPath: "specs/048-shared/plan.md",
          phaseCount: 5,
        },
      });
      expect(planRes.statusCode).toBe(200);

      const reviewRes = await server.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:operator" },
        payload: {
          type: "review_ready",
          projectId: "proj-alpha",
          feature: "048-shared",
          phase: "phase-05",
          prNumber: 77,
          prUrl: "https://github.com/org/alpha/pull/77",
        },
      });
      expect(reviewRes.statusCode).toBe(200);

      const failRes = await server.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:operator" },
        payload: {
          type: "phase_fail",
          projectId: "proj-alpha",
          feature: "048-shared",
          phase: "phase-05",
          error: "gate failed",
        },
      });
      expect(failRes.statusCode).toBe(200);

      const extractFirstAction = (callIndex: number) => {
        const message = spy.mock.calls[callIndex][0];
        const actionsBlock = message.blocks.find(
          (
            b,
          ): b is {
            type: "actions";
            elements: Array<{ action_id: string; value?: string }>;
          } => b.type === "actions",
        );
        expect(actionsBlock).toBeDefined();
        const button = actionsBlock?.elements[0];
        expect(button?.value).toBeDefined();
        return {
          actionId: button?.action_id ?? "",
          parsed: JSON.parse(button?.value ?? "{}") as {
            projectId?: string;
            projectSlug?: string;
            rootTs?: string;
            featureId?: string;
            phaseId?: string;
          },
        };
      };

      for (const [callIndex, expectedActionId, requiredAccess] of [
        [0, "approve_spec", "maintain"],
        [1, "approve_plan", "maintain"],
        [2, "merge_pr", "maintain"],
        [3, "retry_phase", "operate"],
      ] as const) {
        const { actionId, parsed } = extractFirstAction(callIndex);
        expect(actionId).toBe(expectedActionId);

        const decision = evaluateSlackAction([sharedAlpha, sharedBeta], roles, {
          workspaceId: "W-SHARED",
          channelId: "C-SHARED",
          isDirectMessage: false,
          actorUserId: "U-MAINT",
          threadTs: storedThread.rootTs,
          messageTs: "1700000200.000300",
          actionId,
          payloadProjectId: parsed.projectId,
          payloadRootTs: parsed.rootTs,
          featureId: parsed.featureId ?? "",
          phaseId: parsed.phaseId,
          requiredAccess,
          storedThread,
          priorReceipt: null,
        });
        expect(decision).toMatchObject({
          ok: true,
          project: expect.objectContaining({ projectId: "proj-alpha" }),
        });
        expect(parsed).toMatchObject({
          projectId: "proj-alpha",
          projectSlug: "alpha",
          rootTs: "1700000100.000200",
          featureId: "048-shared",
        });
      }
    } finally {
      await server.close();
    }
  });

  it("TR-018 regression: rejects caller-supplied recipient.threadTs that disagrees with the stored feature thread or belongs to another project in a shared channel", async () => {
    const sharedAlpha: EnrolledProject = {
      ...alphaHostedProject,
      slack: {
        workspaceId: "W-SHARED",
        channelId: "C-SHARED",
        opsChannelId: "C-ALPHA-OPS",
        sharedChannel: true,
      },
    };
    const sharedBeta: EnrolledProject = {
      ...betaLocalOnlyProject,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: {
        workspaceId: "W-SHARED",
        channelId: "C-SHARED",
        opsChannelId: "C-BETA-OPS",
        sharedChannel: true,
      },
    };
    const alphaThread: SlackFeatureThread = {
      projectId: "proj-alpha",
      featureId: "048-shared",
      workspaceId: "W-SHARED",
      channelId: "C-SHARED",
      rootTs: "1700000100.000200",
      updatedAt: "2026-11-18T00:00:00.000Z",
    };
    const betaThread: SlackFeatureThread = {
      projectId: "proj-beta",
      featureId: "048-shared",
      workspaceId: "W-SHARED",
      channelId: "C-SHARED",
      rootTs: "1700000999.000999",
      updatedAt: "2026-11-18T00:00:00.000Z",
    };
    const betaOnlyFeatureThread: SlackFeatureThread = {
      projectId: "proj-beta",
      featureId: "049-beta-thread",
      workspaceId: "W-SHARED",
      channelId: "C-SHARED",
      rootTs: "1700000888.000888",
      updatedAt: "2026-11-18T00:00:00.000Z",
    };
    const registry = makeRegistry(
      [sharedAlpha, sharedBeta],
      [
        {
          projectId: "proj-alpha",
          principalType: "google_sub",
          principalId: "iss:alpha-operator",
          role: "operator",
        },
      ],
      {
        "proj-alpha:048-shared": alphaThread,
        "proj-beta:048-shared": betaThread,
        "proj-beta:049-beta-thread": betaOnlyFeatureThread,
      },
    );

    const server = fastify();
    await notifyRoutes(server, {
      registry,
      transport: "hosted",
      resolvePrincipal: (req) => {
        const verified = req.headers["x-verified-test-sub"];
        return typeof verified === "string"
          ? { principalType: "google_sub", principalId: verified }
          : undefined;
      },
    });

    try {
      const spy = vi.spyOn(slackNotify, "notifySlack");

      // Alpha operator attempting to override Alpha's stored thread with Beta's thread in C-SHARED -> 403
      const hijackBound = await server.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:alpha-operator" },
        payload: {
          type: "review_ready",
          projectId: "proj-alpha",
          feature: "048-shared",
          phase: "phase-05",
          prNumber: 77,
          recipient: {
            projectId: "proj-alpha",
            surface: "slack",
            workspaceId: "W-SHARED",
            channelId: "C-SHARED",
            threadTs: betaThread.rootTs,
          },
        },
      });
      expect(hijackBound.statusCode).toBe(403);
      expect(hijackBound.json().code).toBe("THREAD_PROJECT_MISMATCH");

      // Alpha operator attempting to target Beta's stored thread when Alpha has no stored thread yet -> 403
      const hijackUnbound = await server.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:alpha-operator" },
        payload: {
          type: "done_done",
          projectId: "proj-alpha",
          feature: "049-beta-thread",
          recipient: {
            projectId: "proj-alpha",
            surface: "slack",
            workspaceId: "W-SHARED",
            channelId: "C-SHARED",
            threadTs: betaOnlyFeatureThread.rootTs,
          },
        },
      });
      expect(hijackUnbound.statusCode).toBe(403);
      expect(hijackUnbound.json().code).toBe("THREAD_PROJECT_MISMATCH");

      // Alpha operator attempting to target another feature's foreign thread in C-SHARED -> 403
      const hijackOtherFeature = await server.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:alpha-operator" },
        payload: {
          type: "done_done",
          projectId: "proj-alpha",
          feature: "050-alpha-new",
          recipient: {
            projectId: "proj-alpha",
            surface: "slack",
            workspaceId: "W-SHARED",
            channelId: "C-SHARED",
            threadTs: betaOnlyFeatureThread.rootTs,
          },
        },
      });
      expect(hijackOtherFeature.statusCode).toBe(403);
      expect(hijackOtherFeature.json().code).toBe("THREAD_PROJECT_MISMATCH");

      // Alpha operator supplying an unproven threadTs for an unbound feature in C-SHARED -> 403
      const unprovenHint = await server.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:alpha-operator" },
        payload: {
          type: "done_done",
          projectId: "proj-alpha",
          feature: "051-alpha-fresh",
          recipient: {
            projectId: "proj-alpha",
            surface: "slack",
            workspaceId: "W-SHARED",
            channelId: "C-SHARED",
            threadTs: "1700000555.000555",
          },
        },
      });
      expect(unprovenHint.statusCode).toBe(403);
      expect(unprovenHint.json().code).toBe("THREAD_PROJECT_MISMATCH");

      expect(spy).not.toHaveBeenCalled();

      // Authorized matching bound root in C-SHARED still succeeds
      const matchingBound = await server.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:alpha-operator" },
        payload: {
          type: "review_ready",
          projectId: "proj-alpha",
          feature: "048-shared",
          phase: "phase-05",
          prNumber: 77,
          recipient: {
            projectId: "proj-alpha",
            surface: "slack",
            workspaceId: "W-SHARED",
            channelId: "C-SHARED",
            threadTs: alphaThread.rootTs,
          },
        },
      });
      expect(matchingBound.statusCode).toBe(200);

      // Authorized unbound feature in C-SHARED without caller threadTs succeeds without a threadTs
      const unboundWithoutHint = await server.inject({
        method: "POST",
        url: "/api/notify",
        headers: { "x-verified-test-sub": "iss:alpha-operator" },
        payload: {
          type: "done_done",
          projectId: "proj-alpha",
          feature: "050-alpha-new",
          recipient: {
            projectId: "proj-alpha",
            surface: "slack",
            workspaceId: "W-SHARED",
            channelId: "C-SHARED",
          },
        },
      });
      expect(unboundWithoutHint.statusCode).toBe(200);
      expect(spy).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          projectId: "proj-alpha",
          recipient: expect.objectContaining({
            projectId: "proj-alpha",
            surface: "slack",
            workspaceId: "W-SHARED",
            channelId: "C-SHARED",
          }),
        }),
        expect.anything(),
      );
      expect(spy.mock.calls.at(-1)?.[1]?.recipient?.threadTs).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("FR-008: enforces metadata-only policy before building Slack message", async () => {
    const privateProject: EnrolledProject = {
      ...alphaHostedProject,
      projectId: "proj-daybook",
      slug: "daybook",
      name: "Daybook",
      repoSlug: "private-org/daybook-journal",
      notificationPolicy: "metadata-only",
    };
    const registry = makeRegistry(
      [privateProject, alphaHostedProject],
      [
        {
          projectId: "proj-daybook",
          principalType: "google_sub",
          principalId: "iss:operator",
          role: "operator",
        },
        {
          projectId: "proj-alpha",
          principalType: "google_sub",
          principalId: "iss:operator",
          role: "operator",
        },
      ],
    );

    const server = fastify();
    await notifyRoutes(server, {
      registry,
      transport: "hosted",
      resolvePrincipal: () => ({
        principalType: "google_sub",
        principalId: "iss:operator",
      }),
    });

    const canaries = [
      "CANARY_SECRET_STACK",
      "CANARY_GATE_OUTPUT",
      "feat/private-branch-name",
      "private-org/daybook-journal",
      "specs/099-private/spec.md",
      "specs/099-private/plan.md",
      "https://github.com/private-org/daybook-journal/pull/19",
    ];

    try {
      const spy = vi.mocked(slackNotify.notifySlack);
      const requests = [
        {
          type: "phase_start",
          projectId: "proj-daybook",
          feature: "099-private",
          phase: "phase-01",
          branch: "feat/private-branch-name",
        },
        {
          type: "phase_fail",
          projectId: "proj-daybook",
          feature: "099-private",
          phase: "phase-01",
          branch: "feat/private-branch-name",
          error: "Failure: CANARY_SECRET_STACK",
          prUrl: "https://github.com/private-org/daybook-journal/pull/19",
        },
        {
          type: "ci_result",
          projectId: "proj-daybook",
          feature: "099-private",
          phase: "phase-01",
          gateResults: "FAIL: CANARY_GATE_OUTPUT",
        },
        {
          type: "define_spec_ready",
          projectId: "proj-daybook",
          feature: "099-private",
          specPath: "specs/099-private/spec.md",
        },
        {
          type: "define_plan_ready",
          projectId: "proj-daybook",
          feature: "099-private",
          planPath: "specs/099-private/plan.md",
          phaseCount: 4,
        },
      ];

      for (const body of requests) {
        const res = await server.inject({
          method: "POST",
          url: "/api/notify",
          payload: body,
        });
        expect(res.statusCode, body.type).toBe(200);
      }

      expect(spy).toHaveBeenCalledTimes(requests.length);
      for (let i = 0; i < requests.length; i++) {
        const [message, event] = spy.mock.calls[i];
        const serialized = JSON.stringify({ message, event });
        for (const canary of canaries) {
          expect(
            serialized,
            `${requests[i].type} leaked ${canary}`,
          ).not.toContain(canary);
        }
      }

      // Full policy control retains raw error text
      const fullRes = await server.inject({
        method: "POST",
        url: "/api/notify",
        payload: {
          type: "phase_fail",
          projectId: "proj-alpha",
          feature: "057-public",
          phase: "phase-03",
          error: "VISIBLE_FULL_ERROR",
        },
      });
      expect(fullRes.statusCode).toBe(200);
      expect(JSON.stringify(spy.mock.calls.at(-1)?.[0])).toContain(
        "VISIBLE_FULL_ERROR",
      );
    } finally {
      await server.close();
    }
  });
});
