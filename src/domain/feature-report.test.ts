/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import {
  buildFeatureImplementationReport,
  formatApproxDuration,
  renderFeatureReportMarkdown,
} from "./feature-report.js";

describe("feature-report domain policy (054 TR-001)", () => {
  it("assembles a deterministic report with ADR grouping and all five markdown sections", () => {
    const report = buildFeatureImplementationReport({
      featureId: "054-feature-implementation-report",
      verdict: "GO",
      gateSummary: "3/3 passed",
      generatedAt: "2026-12-28T21:00:00.000Z",
      phasesCompleted: ["phase-01", "phase-02"],
      totalCommits: 7,
      durationMs: 1_260_000,
      notableFindings: ["Added URL encoding for slash branch names."],
      adrRows: [
        {
          id: "ADR-011",
          status: "Decided",
          constraint: "Domain MUST NOT import adapters.",
          challenged: false,
        },
        {
          id: "ADR-004",
          status: "Decided",
          constraint: "Every command emits [exit:N | Xs].",
          challenged: true,
          note: "Adjusted Slack summary truncation.",
        },
      ],
      deepLinks: {
        repoUrl: "https://github.com/gforge-esc/gwrk",
        prUrl: "https://github.com/gforge-esc/gwrk/pull/320",
        prFilesUrl: "https://github.com/gforge-esc/gwrk/pull/320/files",
        specUrl:
          "https://github.com/gforge-esc/gwrk/blob/develop/specs/054-feature-implementation-report/spec.md",
        planUrl:
          "https://github.com/gforge-esc/gwrk/blob/develop/specs/054-feature-implementation-report/plan.md",
      },
    });

    expect(report.schemaVersion).toBe(1);
    expect(report.executionLedger).toEqual({
      totalCommits: 7,
      phasesCompleted: ["phase-01", "phase-02"],
      approximateDuration: "21m",
    });
    expect(report.adrStatus.maintained.map((a) => a.id)).toEqual(["ADR-011"]);
    expect(report.adrStatus.challenged.map((a) => a.id)).toEqual(["ADR-004"]);

    const marker = '<!-- gwrk:pr {"phases":[{"id":"phase-01"}]} -->';
    const md = renderFeatureReportMarkdown(
      "feat(054): phases 01-02",
      report,
      marker,
    );
    expect(md).toContain("## Bottom line");
    expect(md).toContain("## Notable findings");
    expect(md).toContain("## Architectural decisions");
    expect(md).toContain("## Execution ledger");
    expect(md).toContain("## Deep links");
    expect(md).toContain("https://github.com/gforge-esc/gwrk/pull/320/files");
    expect(md).toContain(marker);
  });

  it("uses 'not recorded' fallbacks when commit count or duration is missing", () => {
    expect(formatApproxDuration(undefined)).toBe("not recorded");
    expect(formatApproxDuration(45_000)).toBe("<1m");
    expect(formatApproxDuration(4_500_000)).toBe("1h 15m");

    const report = buildFeatureImplementationReport({
      featureId: "054-feature-implementation-report",
      verdict: "GO",
      gateSummary: "not recorded",
      generatedAt: "2026-12-28T21:00:00.000Z",
      phasesCompleted: ["phase-01"],
      notableFindings: [],
      adrRows: [],
      deepLinks: {
        repoUrl: "https://github.com/gforge-esc/gwrk",
        specUrl:
          "https://github.com/gforge-esc/gwrk/blob/develop/specs/054-feature-implementation-report/spec.md",
        planUrl:
          "https://github.com/gforge-esc/gwrk/blob/develop/specs/054-feature-implementation-report/plan.md",
      },
    });
    expect(report.executionLedger.totalCommits).toBe("not recorded");
    expect(report.executionLedger.approximateDuration).toBe("not recorded");
  });
});
