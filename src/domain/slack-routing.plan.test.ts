/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import type {
  EnrolledProject,
  ProjectRoleBinding,
} from "./project-registry.js";
import {
  evaluateSlackRoute,
  requiredAccessForSlackCommand,
} from "./slack-routing.js";
import { SlackPlanSubcommandSchema } from "./slack-status.js";

const PROJECT: EnrolledProject = {
  projectId: "proj-plan-rbac",
  slug: "alpha",
  name: "Alpha",
  repoSlug: "org/alpha",
  trunkBranch: "main",
  localRoot: "/repos/alpha",
  mirrorPath: null,
  runnerPolicy: { allowedKinds: ["local", "hosted"] },
  slack: {
    workspaceId: "T_PLAN",
    channelId: "C_PLAN",
    sharedChannel: false,
  },
  legacyProjectIds: [],
  createdAt: "2026-12-29T00:00:00.000Z",
  updatedAt: "2026-12-29T00:00:00.000Z",
};

const ROLES: ProjectRoleBinding[] = [
  {
    projectId: PROJECT.projectId,
    principalType: "slack_user",
    principalId: "T_PLAN:U_VIEWER",
    role: "viewer",
  },
  {
    projectId: PROJECT.projectId,
    principalType: "slack_user",
    principalId: "T_PLAN:U_OPERATOR",
    role: "operator",
  },
  {
    projectId: PROJECT.projectId,
    principalType: "slack_user",
    principalId: "T_PLAN:U_MAINTAINER",
    role: "maintainer",
  },
];

describe("FR-010 / US-007 / TR-010: Slack RBAC permissions for /gwrk plan", () => {
  it("FR-010: classifies plan read and sync access levels", () => {
    expect(requiredAccessForSlackCommand("plan")).toBe("read");
    expect(requiredAccessForSlackCommand("plan", "status")).toBe("read");
    expect(requiredAccessForSlackCommand("plan", "next")).toBe("read");
    expect(requiredAccessForSlackCommand("plan", "waves")).toBe("read");
    expect(requiredAccessForSlackCommand("plan", "critical")).toBe("read");
    expect(requiredAccessForSlackCommand("plan", "verify")).toBe("read");

    expect(requiredAccessForSlackCommand("plan", "sync")).toBe("operate");

    // Fail-closed default for unknown subarguments
    expect(requiredAccessForSlackCommand("plan", "unknown")).toBe("maintain");
    expect(requiredAccessForSlackCommand("plan", "reset")).toBe("maintain");
  });

  it("FR-010 / TC-002: enforces viewer read access, operator sync access, and maintainer fail-closed default", () => {
    const viewerRead = evaluateSlackRoute([PROJECT], ROLES, {
      workspaceId: "T_PLAN",
      channelId: "C_PLAN",
      isDirectMessage: false,
      actorUserId: "U_VIEWER",
      requiredAccess: requiredAccessForSlackCommand("plan", "waves"),
    });
    expect(viewerRead).toMatchObject({ ok: true, role: "viewer" });

    const viewerSync = evaluateSlackRoute([PROJECT], ROLES, {
      workspaceId: "T_PLAN",
      channelId: "C_PLAN",
      isDirectMessage: false,
      actorUserId: "U_VIEWER",
      requiredAccess: requiredAccessForSlackCommand("plan", "sync"),
    });
    expect(viewerSync).toMatchObject({
      ok: false,
      code: "INSUFFICIENT_ROLE",
    });

    const operatorSync = evaluateSlackRoute([PROJECT], ROLES, {
      workspaceId: "T_PLAN",
      channelId: "C_PLAN",
      isDirectMessage: false,
      actorUserId: "U_OPERATOR",
      requiredAccess: requiredAccessForSlackCommand("plan", "sync"),
    });
    expect(operatorSync).toMatchObject({ ok: true, role: "operator" });

    const operatorUnknown = evaluateSlackRoute([PROJECT], ROLES, {
      workspaceId: "T_PLAN",
      channelId: "C_PLAN",
      isDirectMessage: false,
      actorUserId: "U_OPERATOR",
      requiredAccess: requiredAccessForSlackCommand("plan", "bogus"),
    });
    expect(operatorUnknown).toMatchObject({
      ok: false,
      code: "INSUFFICIENT_ROLE",
    });
  });
});

describe("FR-002 / US-002 / TR-002: Slack RBAC and schema for /gwrk plan features", () => {
  it("FR-002: authorizes plan features as read access", () => {
    expect(SlackPlanSubcommandSchema.safeParse("features").success).toBe(true);
    expect(SlackPlanSubcommandSchema.safeParse("bogus").success).toBe(false);

    expect(requiredAccessForSlackCommand("plan", "features")).toBe("read");
    expect(requiredAccessForSlackCommand("plan", "sync")).toBe("operate");
    expect(requiredAccessForSlackCommand("plan", "bogus")).toBe("maintain");

    const viewerFeatures = evaluateSlackRoute([PROJECT], ROLES, {
      workspaceId: "T_PLAN",
      channelId: "C_PLAN",
      isDirectMessage: false,
      actorUserId: "U_VIEWER",
      requiredAccess: requiredAccessForSlackCommand("plan", "features"),
    });
    expect(viewerFeatures).toMatchObject({ ok: true, role: "viewer" });

    const viewerSync = evaluateSlackRoute([PROJECT], ROLES, {
      workspaceId: "T_PLAN",
      channelId: "C_PLAN",
      isDirectMessage: false,
      actorUserId: "U_VIEWER",
      requiredAccess: requiredAccessForSlackCommand("plan", "sync"),
    });
    expect(viewerSync).toMatchObject({
      ok: false,
      code: "INSUFFICIENT_ROLE",
    });

    const operatorBogus = evaluateSlackRoute([PROJECT], ROLES, {
      workspaceId: "T_PLAN",
      channelId: "C_PLAN",
      isDirectMessage: false,
      actorUserId: "U_OPERATOR",
      requiredAccess: requiredAccessForSlackCommand("plan", "bogus"),
    });
    expect(operatorBogus).toMatchObject({
      ok: false,
      code: "INSUFFICIENT_ROLE",
    });

    const maintainerBogus = evaluateSlackRoute([PROJECT], ROLES, {
      workspaceId: "T_PLAN",
      channelId: "C_PLAN",
      isDirectMessage: false,
      actorUserId: "U_MAINTAINER",
      requiredAccess: requiredAccessForSlackCommand("plan", "bogus"),
    });
    expect(maintainerBogus).toMatchObject({ ok: true, role: "maintainer" });
  });
});
