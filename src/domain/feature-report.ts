/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { GitHubDeepLinks } from "./github-links.js";

export interface FeatureReportAdrInput {
  id: string;
  status: string;
  constraint: string;
  challenged?: boolean;
  note?: string;
}

export interface FeatureReportAdrEntry {
  id: string;
  status: string;
  constraint: string;
  note?: string;
}

export interface FeatureImplementationReportInput {
  featureId: string;
  verdict: "GO" | "NO-GO" | string;
  gateSummary: string;
  generatedAt: string;
  phasesCompleted: readonly string[];
  totalCommits?: number;
  durationMs?: number;
  notableFindings: readonly string[];
  adrRows: readonly FeatureReportAdrInput[];
  deepLinks: GitHubDeepLinks;
}

export interface FeatureImplementationReport {
  schemaVersion: 1;
  generatedAt: string;
  featureId: string;
  verdict: string;
  gateSummary: string;
  notableFindings: string[];
  adrStatus: {
    maintained: FeatureReportAdrEntry[];
    challenged: FeatureReportAdrEntry[];
  };
  executionLedger: {
    totalCommits: number | "not recorded";
    phasesCompleted: string[];
    approximateDuration: string;
  };
  deepLinks: GitHubDeepLinks;
}

/**
 * Format duration in milliseconds as a concise human string for mobile review.
 */
export function formatApproxDuration(durationMs: number | undefined): string {
  if (
    durationMs === undefined ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  ) {
    return "not recorded";
  }
  if (durationMs < 60_000) return "<1m";
  const minutes = Math.round(durationMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem === 0 ? `${hours}h` : `${hours}h ${rem}m`;
}

/**
 * Parse ADR table rows from `.gwrk/decisions/index.md` into structured inputs.
 */
export function parseDecisionIndexRows(
  indexMarkdown: string,
): FeatureReportAdrInput[] {
  const rows: FeatureReportAdrInput[] = [];
  for (const line of indexMarkdown.split("\n")) {
    const match = line.match(
      /^\|\s*(ADR-\d{3})\s*\|[^|]*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/,
    );
    if (!match) continue;
    rows.push({
      id: match[1],
      status: match[2],
      constraint: match[3],
      challenged: false,
    });
  }
  return rows;
}

/**
 * Assemble a deterministic decision-grade feature implementation report (Spec 054).
 */
export function buildFeatureImplementationReport(
  input: FeatureImplementationReportInput,
): FeatureImplementationReport {
  const maintained: FeatureReportAdrEntry[] = [];
  const challenged: FeatureReportAdrEntry[] = [];
  for (const row of input.adrRows) {
    const entry: FeatureReportAdrEntry = {
      id: row.id,
      status: row.status,
      constraint: row.constraint,
      ...(row.note ? { note: row.note } : {}),
    };
    if (row.challenged) challenged.push(entry);
    else maintained.push(entry);
  }

  return {
    schemaVersion: 1,
    generatedAt: input.generatedAt,
    featureId: input.featureId,
    verdict: input.verdict,
    gateSummary: input.gateSummary || "not recorded",
    notableFindings: [...input.notableFindings],
    adrStatus: { maintained, challenged },
    executionLedger: {
      totalCommits:
        input.totalCommits !== undefined &&
        Number.isInteger(input.totalCommits) &&
        input.totalCommits >= 0
          ? input.totalCommits
          : "not recorded",
      phasesCompleted: [...input.phasesCompleted],
      approximateDuration: formatApproxDuration(input.durationMs),
    },
    deepLinks: { ...input.deepLinks },
  };
}

/**
 * Render the five-section feature implementation report markdown for PR bodies.
 */
export function renderFeatureReportMarkdown(
  title: string,
  report: FeatureImplementationReport,
  prMetaMarker: string,
  phaseDetailsMarkdown?: string,
): string {
  const prLink = report.deepLinks.prUrl
    ? `[PR](${report.deepLinks.prUrl})`
    : "not recorded";
  const findings =
    report.notableFindings.length > 0
      ? report.notableFindings.map((item) => `- ${item}`).join("\n")
      : "- None recorded during execution.";

  const adrLines: string[] = [];
  if (
    report.adrStatus.maintained.length === 0 &&
    report.adrStatus.challenged.length === 0
  ) {
    adrLines.push("- No ADR index entries recorded.");
  } else {
    if (report.adrStatus.maintained.length > 0) {
      adrLines.push(
        `- Maintained: ${report.adrStatus.maintained.map((a) => `\`${a.id}\``).join(", ")}`,
      );
    }
    for (const item of report.adrStatus.challenged) {
      adrLines.push(
        `- Challenged: \`${item.id}\` (${item.note ?? item.constraint})`,
      );
    }
  }

  const linkLines = [
    report.deepLinks.prUrl
      ? `- [PR overview](${report.deepLinks.prUrl})`
      : null,
    report.deepLinks.prFilesUrl
      ? `- [Changed files](${report.deepLinks.prFilesUrl})`
      : null,
    `- [Spec](${report.deepLinks.specUrl})`,
    `- [Plan](${report.deepLinks.planUrl})`,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  const phaseSection = phaseDetailsMarkdown
    ? `\n\n${phaseDetailsMarkdown}`
    : "";

  return `## ${title}

## Bottom line

Feature \`${report.featureId}\` finished with verdict \`${report.verdict}\`. Gates: ${report.gateSummary}. Review link: ${prLink}.

## Notable findings

${findings}

## Architectural decisions

${adrLines.join("\n")}

## Execution ledger

| Field | Value |
|---|---|
| Total commits | ${report.executionLedger.totalCommits} |
| Phases completed | ${report.executionLedger.phasesCompleted.length > 0 ? report.executionLedger.phasesCompleted.join(", ") : "not recorded"} |
| Approximate duration | ${report.executionLedger.approximateDuration} |

## Deep links

${linkLines}${phaseSection}

---
_Generated by gwrk ship_
${prMetaMarker}`;
}

/**
 * Format a compact Slack review summary from a persisted feature report.
 */
export function formatFeatureReportSlackSummary(
  report: FeatureImplementationReport,
): string {
  const adrCount = report.adrStatus.maintained.length;
  const challengedCount = report.adrStatus.challenged.length;
  const adrLine =
    challengedCount > 0
      ? `${adrCount} maintained, ${challengedCount} challenged`
      : `${adrCount} maintained`;
  const links = [
    report.deepLinks.prUrl ? `<${report.deepLinks.prUrl}|PR>` : null,
    report.deepLinks.prFilesUrl
      ? `<${report.deepLinks.prFilesUrl}|Changed files>`
      : null,
    `<${report.deepLinks.specUrl}|Spec>`,
    `<${report.deepLinks.planUrl}|Plan>`,
  ].filter((item): item is string => item !== null);

  const lines = [
    `*Feature report:* ${report.featureId} (\`${report.verdict}\`)`,
    `*Gates:* ${report.gateSummary}`,
    `*Commits:* ${report.executionLedger.totalCommits} · *Duration:* ${report.executionLedger.approximateDuration} · *ADRs:* ${adrLine}`,
  ];
  if (report.notableFindings.length > 0) {
    lines.push(`*Findings:* ${report.notableFindings.slice(0, 3).join("; ")}`);
  }
  lines.push(`*Links:* ${links.join(" · ")}`);
  return lines.join("\n");
}
