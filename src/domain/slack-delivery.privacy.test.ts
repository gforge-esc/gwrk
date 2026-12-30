/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import * as domainBarrel from "./index.js";
import {
  type NotifyRedactionInput,
  sanitizeNotifyPayloadForPolicy,
} from "./slack-delivery.js";

const CANARIES = [
  "CANARY_RAW_STACK_TRACE_SECRET",
  "CANARY_GATE_STDOUT_LEAK",
  "feat/private-daybook-journal",
  "private-org/daybook-secret",
  "specs/099-private-diary/spec.md",
  "specs/099-private-diary/plan.md",
  "https://github.com/private-org/daybook-secret/pull/88",
  "daybook-private-repo",
] as const;

const PRIVATE_PAYLOAD: NotifyRedactionInput = {
  type: "phase_fail",
  projectId: "proj-daybook",
  feature: "099-private-diary",
  phase: "phase-02",
  prNumber: 88,
  prUrl: "https://github.com/private-org/daybook-secret/pull/88",
  error: "Fatal failure: CANARY_RAW_STACK_TRACE_SECRET at line 42",
  gateResults: "T001 FAIL: CANARY_GATE_STDOUT_LEAK",
  branch: "feat/private-daybook-journal",
  repoSlug: "private-org/daybook-secret",
  specPath: "specs/099-private-diary/spec.md",
  planPath: "specs/099-private-diary/plan.md",
  phaseCount: 4,
  pulseReport: {
    generatedAt: "2026-12-29T12:00:00.000Z",
    repositories: [
      { repoName: "daybook-private-repo", mainLoc: 1200, draftLoc: 300 },
      { repoName: "second-private-repo", mainLoc: 500, draftLoc: 100 },
    ],
    specProgress: { totalSpecs: 12, totalPlans: 9 },
  },
  compressionReport: {
    compression: { pointCompression: 4.5, totalCompression: 6.2 },
    actuals: {
      activeCodingMinutes: 45,
      deliveryWindowHours: 3,
      dormancyDays: 0,
    },
  },
};

describe("FR-003: strips private error and artifact details under metadata-only policy", () => {
  it("TR-003 US-002 re-exports sanitizeNotifyPayloadForPolicy from the domain barrel", () => {
    expect(domainBarrel).toHaveProperty("sanitizeNotifyPayloadForPolicy");
  });

  it("TR-003 US-002 removes all canary private fields while keeping counts, status, slug, and safe portal link", () => {
    const result = sanitizeNotifyPayloadForPolicy(
      "metadata-only",
      PRIVATE_PAYLOAD,
      {
        projectSlug: "daybook",
        safePortalOrigin: "https://gwrk.gforge.ai",
        safePortalUrl: "https://gwrk.gforge.ai/?project=daybook",
      },
    );

    expect(result.redacted).toBe(true);
    if (!result.redacted) throw new Error("Expected redacted result");

    const serialized = JSON.stringify(result);
    for (const canary of CANARIES) {
      expect(serialized, `canary leaked: ${canary}`).not.toContain(canary);
    }

    expect(result.summary.type).toBe("phase_fail");
    expect(result.summary.statusLabel.length).toBeGreaterThan(0);
    expect(result.summary.projectSlug).toBe("daybook");
    expect(result.summary.counts).toMatchObject({
      phaseCount: 4,
      repositoryCount: 2,
      totalSpecs: 12,
      totalPlans: 9,
    });
    expect(result.summary.safeLinks).toEqual([
      "https://gwrk.gforge.ai/?project=daybook",
    ]);
    expect(result.sanitizedPayload).not.toHaveProperty("error");
    expect(result.sanitizedPayload).not.toHaveProperty("gateResults");
    expect(result.sanitizedPayload).not.toHaveProperty("branch");
    expect(result.sanitizedPayload).not.toHaveProperty("repoSlug");
    expect(result.sanitizedPayload).not.toHaveProperty("specPath");
    expect(result.sanitizedPayload).not.toHaveProperty("planPath");
  });

  it("TR-003 US-002 drops non-matching safePortalUrl origins under metadata-only policy", () => {
    const result = sanitizeNotifyPayloadForPolicy(
      "metadata-only",
      PRIVATE_PAYLOAD,
      {
        projectSlug: "daybook",
        safePortalOrigin: "https://gwrk.gforge.ai",
        safePortalUrl: "https://evil.example/leak",
      },
    );
    expect(result.redacted).toBe(true);
    if (!result.redacted) throw new Error("Expected redacted result");
    expect(result.summary.safeLinks).toEqual([]);
  });

  it("TR-003 US-002 leaves notification payloads untouched when policy is full or undefined", () => {
    const fullResult = sanitizeNotifyPayloadForPolicy("full", PRIVATE_PAYLOAD, {
      projectSlug: "alpha",
    });
    expect(fullResult).toEqual({ redacted: false, payload: PRIVATE_PAYLOAD });

    const defaultResult = sanitizeNotifyPayloadForPolicy(
      undefined,
      PRIVATE_PAYLOAD,
    );
    expect(defaultResult).toEqual({
      redacted: false,
      payload: PRIVATE_PAYLOAD,
    });
  });
});
