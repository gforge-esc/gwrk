/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  EnrolledProject,
  ProjectRoleBinding,
} from "../../domain/project-registry.js";
import type { ProjectRegistryPort } from "../../ports/store-port.js";
import * as slackNotify from "../slack-notify.js";
import { notifyRoutes } from "./notify.js";

vi.mock("../slack-notify.js", () => ({ notifySlack: vi.fn() }));

const daybookPrivateProject: EnrolledProject = {
  projectId: "proj-daybook",
  slug: "daybook",
  name: "Daybook",
  repoSlug: "private-org/daybook-journal",
  trunkBranch: "main",
  notificationPolicy: "metadata-only",
  localRoot: "/repos/daybook",
  mirrorPath: "/mirrors/daybook",
  runnerPolicy: { allowedKinds: ["local", "hosted"] },
  slack: {
    workspaceId: "W-PRIV",
    channelId: "C-DAYBOOK",
    opsChannelId: "C-DAYBOOK-OPS",
    sharedChannel: false,
  },
  legacyProjectIds: [],
  createdAt: "2026-12-29T00:00:00.000Z",
  updatedAt: "2026-12-29T00:00:00.000Z",
};

const alphaFullProject: EnrolledProject = {
  projectId: "proj-alpha",
  slug: "alpha",
  name: "Alpha",
  repoSlug: "org/alpha",
  trunkBranch: "main",
  notificationPolicy: "full",
  localRoot: "/repos/alpha",
  mirrorPath: "/mirrors/alpha",
  runnerPolicy: { allowedKinds: ["local", "hosted"] },
  slack: {
    workspaceId: "W-PUB",
    channelId: "C-ALPHA",
    opsChannelId: "C-ALPHA-OPS",
    sharedChannel: false,
  },
  legacyProjectIds: [],
  createdAt: "2026-12-29T00:00:00.000Z",
  updatedAt: "2026-12-29T00:00:00.000Z",
};

function makeRegistry(
  projects: EnrolledProject[],
  roles: ProjectRoleBinding[],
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
    getFeatureThread: () => null,
    bindFeatureThread: (t) => t,
    getActionReceipt: () => null,
    claimActionReceipt: () => true,
    completeActionReceipt: () => true,
    close: () => {},
  };
}

describe.skip("FR-008 / US-002 / TR-008: POST /api/notify metadata-only privacy enforcement", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("FR-008: enforces metadata-only policy before building Slack message", async () => {
    const registry = makeRegistry(
      [daybookPrivateProject, alphaFullProject],
      [
        {
          projectId: "proj-daybook",
          principalType: "google_sub",
          principalId: "iss:op",
          role: "operator",
        },
        {
          projectId: "proj-alpha",
          principalType: "google_sub",
          principalId: "iss:op",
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
        principalId: "iss:op",
      }),
    });

    const canaries = [
      "CANARY_DAYBOOK_ERROR_STACK",
      "CANARY_DAYBOOK_GATE_FAIL",
      "feat/private-diary-entry",
      "private-org/daybook-journal",
      "specs/099-diary/spec.md",
      "specs/099-diary/plan.md",
      "https://github.com/private-org/daybook-journal/pull/77",
      "daybook-secret-repo",
    ];

    try {
      const spy = vi.mocked(slackNotify.notifySlack);

      const payloads = [
        {
          type: "phase_fail",
          projectId: "proj-daybook",
          feature: "099-diary",
          phase: "phase-01",
          branch: "feat/private-diary-entry",
          error: "Crash: CANARY_DAYBOOK_ERROR_STACK",
          prUrl: "https://github.com/private-org/daybook-journal/pull/77",
        },
        {
          type: "ci_result",
          projectId: "proj-daybook",
          feature: "099-diary",
          phase: "phase-01",
          gateResults: "FAIL: CANARY_DAYBOOK_GATE_FAIL",
        },
        {
          type: "define_spec_ready",
          projectId: "proj-daybook",
          feature: "099-diary",
          specPath: "specs/099-diary/spec.md",
        },
        {
          type: "define_plan_ready",
          projectId: "proj-daybook",
          feature: "099-diary",
          planPath: "specs/099-diary/plan.md",
          phaseCount: 3,
        },
        {
          type: "pulse",
          projectId: "proj-daybook",
          feature: "099-diary",
          pulseReport: {
            generatedAt: "2026-12-29T12:00:00.000Z",
            repositories: [{ repoName: "daybook-secret-repo", mainLoc: 900 }],
            specProgress: { totalSpecs: 5, totalPlans: 3 },
          },
        },
      ];

      for (const body of payloads) {
        const res = await server.inject({
          method: "POST",
          url: "/api/notify",
          payload: body,
        });
        expect(res.statusCode, body.type).toBe(200);
      }

      expect(spy).toHaveBeenCalledTimes(payloads.length);
      for (let i = 0; i < payloads.length; i++) {
        const [message, event] = spy.mock.calls[i];
        const combined = JSON.stringify({ message, event });
        for (const canary of canaries) {
          expect(
            combined,
            `${payloads[i].type} leaked ${canary}`,
          ).not.toContain(canary);
        }
      }

      // Control check: full notificationPolicy project preserves error text
      const fullRes = await server.inject({
        method: "POST",
        url: "/api/notify",
        payload: {
          type: "phase_fail",
          projectId: "proj-alpha",
          feature: "057-public",
          phase: "phase-01",
          error: "PUBLIC_DIAGNOSTIC_ERROR",
        },
      });
      expect(fullRes.statusCode).toBe(200);
      const lastCall = spy.mock.calls.at(-1);
      expect(JSON.stringify(lastCall?.[0])).toContain(
        "PUBLIC_DIAGNOSTIC_ERROR",
      );
    } finally {
      await server.close();
    }
  });
});
