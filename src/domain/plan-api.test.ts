/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import * as domainBarrel from "./index.js";
import {
  CommitmentSummarySchema,
  DECISION_FINDINGS_MAX_ITEMS,
  DecisionCitationSummarySchema,
  DecisionsQuerySchema,
  DecisionsResponseSchema,
  GateMetadataSchema,
  PlanCriticalResponseSchema,
  PlanFeatureDetailResponseSchema,
  PlanFeaturesQuerySchema,
  PlanFeaturesResponseSchema,
  PlanSyncRequestSchema,
  PlanSyncResponseSchema,
  PlanVerifyResponseSchema,
  PlanWavesQuerySchema,
  PlanWavesResponseSchema,
  PortfolioProjectSummarySchema,
  PostRunRequestSchema,
  PostRunResponseSchema,
  ProjectsResponseSchema,
  RUNS_LIST_DEFAULT_LIMIT,
  RUNS_LIST_MAX_LIMIT,
  RUN_LOG_SNIPPET_MAX_CHARS,
  RunDetailResponseSchema,
  RunDetailSchema,
  RunsListResponseSchema,
  RunsQuerySchema,
} from "./plan-api.js";

describe("FR-002: validates four-level API request and response schemas", () => {
  it("TR-002 US-001 exports constants and schemas through src/domain/index.ts", () => {
    expect(RUN_LOG_SNIPPET_MAX_CHARS).toBe(4096);
    expect(RUNS_LIST_DEFAULT_LIMIT).toBe(50);
    expect(RUNS_LIST_MAX_LIMIT).toBe(200);
    expect(DECISION_FINDINGS_MAX_ITEMS).toBe(100);

    expect(Object.keys(domainBarrel)).toEqual(
      expect.arrayContaining([
        "RUN_LOG_SNIPPET_MAX_CHARS",
        "RUNS_LIST_DEFAULT_LIMIT",
        "RUNS_LIST_MAX_LIMIT",
        "DECISION_FINDINGS_MAX_ITEMS",
        "PortfolioProjectSummarySchema",
        "ProjectsResponseSchema",
        "PlanFeaturesQuerySchema",
        "PlanFeaturesResponseSchema",
        "PlanFeatureDetailResponseSchema",
        "PlanWavesQuerySchema",
        "PlanWavesResponseSchema",
        "PlanCriticalResponseSchema",
        "PlanVerifyResponseSchema",
        "PlanSyncRequestSchema",
        "PlanSyncResponseSchema",
        "DecisionsQuerySchema",
        "DecisionsResponseSchema",
        "RunsQuerySchema",
        "RunSummarySchema",
        "RunDetailSchema",
        "RunsListResponseSchema",
        "RunDetailResponseSchema",
        "PostRunRequestSchema",
        "PostRunResponseSchema",
      ]),
    );
  });

  it("TR-002 US-001 validates Level 0 portfolio and Level 1-2 plan schemas", () => {
    const portfolio = ProjectsResponseSchema.parse({
      projects: [
        {
          projectId: "proj-alpha",
          slug: "alpha",
          name: "Alpha",
          repoSlug: "org/alpha",
          trunkBranch: "main",
          notificationPolicy: "metadata-only",
          openInitiativeCount: 3,
          totalInitiativeCount: 10,
          openPrCount: 1,
          proposedAdrCount: 2,
          driftCount: 0,
          activeAgentCount: 1,
        },
      ],
    });
    expect(portfolio.projects).toHaveLength(1);
    expect(
      PortfolioProjectSummarySchema.safeParse({
        ...portfolio.projects[0],
        notificationPolicy: "invalid-policy",
      }).success,
    ).toBe(false);

    expect(PlanFeaturesQuerySchema.parse({})).toEqual({ stage: "all" });
    expect(PlanFeaturesQuerySchema.safeParse({ stage: "BOGUS" }).success).toBe(
      false,
    );

    const featuresRes = PlanFeaturesResponseSchema.parse({
      projectId: "proj-alpha",
      features: [
        {
          id: "057-remote-phone-home-and-plan-api",
          name: "Remote Phone-Home",
          status: "IN_PROGRESS",
          spTotal: 13,
          phases: [
            {
              id: "057-remote-phone-home-and-plan-api/phase-01",
              featureId: "057-remote-phone-home-and-plan-api",
              name: "Contracts",
              status: "IN_PROGRESS",
              health: "CLEAN",
              spEstimate: 5,
              seq: 1,
            },
          ],
        },
      ],
      lifecycleCounts: {
        SHIPPED: 0,
        IN_PROGRESS: 1,
        DEFINED: 0,
        SPECIFIED: 0,
        PLANNED: 0,
        CLOSED: 0,
        total: 1,
      },
    });
    expect(featuresRes.features[0].id).toBe(
      "057-remote-phone-home-and-plan-api",
    );

    const detail = PlanFeatureDetailResponseSchema.parse({
      projectId: "proj-alpha",
      feature: featuresRes.features[0],
      phases: [
        {
          id: "phase-01",
          name: "Contracts",
          status: "IN_PROGRESS",
          health: "CLEAN",
          spEstimate: 5,
          seq: 1,
          tasks: [
            {
              id: "T001",
              title: "Add schemas",
              status: "open",
              sp: 2,
              gate: GateMetadataSchema.parse({
                path: "specs/057-remote-phone-home-and-plan-api/gates/T001-gate.sh",
                exists: true,
                authored: true,
                latestExitCode: 0,
              }),
            },
          ],
        },
      ],
      commitments: [
        CommitmentSummarySchema.parse({
          kind: "spec",
          path: "specs/057-remote-phone-home-and-plan-api/spec.md",
          exists: true,
        }),
      ],
      openPrs: [
        {
          featureId: "057-remote-phone-home-and-plan-api",
          phaseId: "phase-01",
          prNumber: 350,
          prUrl: "https://github.com/org/alpha/pull/350",
        },
      ],
      recentRuns: [],
    });
    expect(detail.phases[0].tasks[0].gate.authored).toBe(true);

    expect(PlanWavesQuerySchema.parse({ all: "true" })).toEqual({
      all: "true",
    });
    expect(
      PlanWavesResponseSchema.parse({
        projectId: "proj-alpha",
        all: false,
        waves: [
          [
            {
              id: "057-remote/phase-01",
              featureId: "057-remote",
              name: "Contracts",
              spEstimate: 5,
            },
          ],
        ],
      }).waves,
    ).toHaveLength(1);
    expect(
      PlanCriticalResponseSchema.parse({
        projectId: "proj-alpha",
        path: [],
        warnings: [],
      }).path,
    ).toEqual([]);
    expect(
      PlanVerifyResponseSchema.parse({
        projectId: "proj-alpha",
        results: [{ featureId: "057-remote", status: "CLEAN" }],
        inversions: [],
        driftCount: 0,
      }).driftCount,
    ).toBe(0);
    expect(PlanSyncRequestSchema.safeParse({ extraField: true }).success).toBe(
      false,
    );
    expect(
      PlanSyncResponseSchema.parse({
        ok: true,
        projectId: "proj-alpha",
        sync: {
          added: [],
          skipped: [],
          phasesInserted: 0,
          pruned: [],
          reconciled: [],
        },
      }).ok,
    ).toBe(true);
  });

  it("TR-002 US-001 enforces Decisions and Runs bounds and rejects malformed inputs", () => {
    expect(DecisionsQuerySchema.parse({})).toEqual({ status: "all" });
    expect(
      DecisionsQuerySchema.safeParse({ status: "Superseded" }).success,
    ).toBe(false);

    const oversizedFindings = Array.from({ length: 101 }, (_, idx) => ({
      file: `src/f${idx}.ts`,
      line: 1,
      assertion: 1 as const,
      message: "dangling",
    }));
    expect(
      DecisionCitationSummarySchema.safeParse({
        ok: false,
        findingCount: 101,
        findings: oversizedFindings,
      }).success,
    ).toBe(false);

    expect(
      DecisionsResponseSchema.parse({
        projectId: "proj-alpha",
        rows: [
          {
            id: "ADR-014",
            scope: "hosted auth",
            status: "Decided",
            constraint: "MUST verify tokens",
          },
        ],
        hash: "abcdef0123456789",
        indexCheck: { ok: true, divergent: [], message: null },
        citationSummary: { ok: true, findingCount: 0, findings: [] },
      }).rows,
    ).toHaveLength(1);

    expect(RunsQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(RunsQuerySchema.safeParse({ limit: 201 }).success).toBe(false);
    expect(RunsQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(RunsQuerySchema.safeParse({ runId: "abc" }).success).toBe(false);

    const baseRun = {
      id: 1,
      projectId: "proj-alpha",
      featureId: "057-remote",
      phaseId: "phase-01",
      command: "ship",
      agentBackend: "agy",
      model: "gemini-pro",
      workflow: "work-until-done",
      attempt: 1,
      startedAt: "2026-12-29T10:00:00.000Z",
      finishedAt: "2026-12-29T10:05:00.000Z",
      exitCode: 0,
      durationS: 300,
      gateResult: "pass",
      reviewVerdict: "GO",
      retryReason: null,
      filesChanged: 4,
      linesAdded: 120,
      linesDeleted: 10,
      prNumber: 350,
      prUrl: "https://github.com/org/alpha/pull/350",
      status: "completed",
      mergeCommitSha: null,
      deviceId: "dev-1",
      hostname: "macbook",
      tokensIn: 1000,
      tokensOut: 500,
      costUsd: 0.25,
    };

    expect(
      RunsListResponseSchema.parse({ projectId: "proj-alpha", runs: [baseRun] })
        .runs,
    ).toHaveLength(1);
    expect(
      RunDetailResponseSchema.parse({
        projectId: "proj-alpha",
        run: { ...baseRun, logSnippet: "a".repeat(4096) },
      }).run.logSnippet,
    ).toHaveLength(4096);
    expect(
      RunDetailSchema.safeParse({
        ...baseRun,
        logSnippet: "a".repeat(4097),
      }).success,
    ).toBe(false);

    expect(
      PostRunRequestSchema.parse({
        featureId: "057-remote",
        command: "ship",
        prNumber: 350,
        prUrl: "https://github.com/org/alpha/pull/350",
      }).prNumber,
    ).toBe(350);
    expect(
      PostRunRequestSchema.safeParse({
        featureId: "057-remote",
        command: "ship",
        prUrl: "javascript:alert(1)",
      }).success,
    ).toBe(false);
    expect(
      PostRunRequestSchema.safeParse({
        featureId: "057-remote",
        command: "ship",
        logFile: "/etc/passwd",
      }).success,
    ).toBe(false);
    expect(
      PostRunRequestSchema.safeParse({
        featureId: "057-remote",
        command: "ship",
        filesChanged: -1,
      }).success,
    ).toBe(false);
    expect(
      PostRunResponseSchema.parse({
        ok: true,
        runId: 42,
        projectId: "proj-alpha",
      }).runId,
    ).toBe(42);
  });
});
