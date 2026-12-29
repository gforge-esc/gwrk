/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { z } from "zod";

export const SLACK_MRKDWN_HARD_LIMIT = 3000;
export const SLACK_MRKDWN_TARGET_LIMIT = 2900;

const READY_QUEUE_STATUS_CAP = 5;
const ACTIVE_PHASES_STATUS_CAP = 5;
const INVERSIONS_STATUS_CAP = 5;
const OPEN_PRS_STATUS_CAP = 5;
const PROPOSALS_STATUS_CAP = 5;
const ACTIVE_DISPATCHES_STATUS_CAP = 5;
const PROPOSAL_DETAIL_MAX_CHARS = 80;

export const SlackPlanSubcommandSchema = z.enum([
  "status",
  "next",
  "waves",
  "critical",
  "verify",
  "sync",
]);
export type SlackPlanSubcommand = z.infer<typeof SlackPlanSubcommandSchema>;

export const PlanLifecycleCountsSchema = z.object({
  SHIPPED: z.number().int().nonnegative(),
  IN_PROGRESS: z.number().int().nonnegative(),
  DEFINED: z.number().int().nonnegative(),
  SPECIFIED: z.number().int().nonnegative(),
  PLANNED: z.number().int().nonnegative(),
  CLOSED: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type PlanLifecycleCounts = z.infer<typeof PlanLifecycleCountsSchema>;

export const PlanPhaseSummarySchema = z.object({
  id: z.string(),
  featureId: z.string(),
  name: z.string(),
  spEstimate: z.number().nonnegative(),
});
export type PlanPhaseSummary = z.infer<typeof PlanPhaseSummarySchema>;

export const PlanStatusInversionSchema = z.object({
  phaseId: z.string(),
  blockedBy: z.array(z.string()),
});
export type PlanStatusInversion = z.infer<typeof PlanStatusInversionSchema>;

export const PlanStatusSummarySchema = z.object({
  lifecycleCounts: PlanLifecycleCountsSchema,
  activePhases: z.array(PlanPhaseSummarySchema),
  readyQueue: z.array(PlanPhaseSummarySchema),
  statusInversions: z.array(PlanStatusInversionSchema),
  pendingProposalCount: z.number().int().nonnegative(),
  driftCount: z.number().int().nonnegative().nullable(),
});
export type PlanStatusSummary = z.infer<typeof PlanStatusSummarySchema>;

export const HarvestCursorSummarySchema = z.object({
  lastPolledAt: z.string(),
  lastTerminalAt: z.string().nullable(),
  lastPrNumber: z.number().int().nullable(),
  lastError: z.string().nullable(),
});
export type HarvestCursorSummary = z.infer<typeof HarvestCursorSummarySchema>;

export const PlanSyncCountsSchema = z.object({
  added: z.array(z.string()),
  skipped: z.array(z.string()),
  phasesInserted: z.number().int().nonnegative(),
  pruned: z.array(z.string()),
  reconciled: z.array(z.string()),
});
export type PlanSyncCounts = z.infer<typeof PlanSyncCountsSchema>;

export interface SlackMrkdwnSectionBlock {
  type: "section";
  text: {
    type: "mrkdwn";
    text: string;
  };
}

export interface SlackOpenPrItem {
  featureId: string;
  phaseId: string | null;
  prNumber: number;
  prUrl: string | null;
}

export interface SlackPendingProposalItem {
  id: string;
  targetPhaseId: string;
  proposalType: string;
  detail: string | null;
}

export interface SlackActiveDispatchItem {
  featureId: string;
  phaseId: string;
  status: string;
}

export interface SlackStatusSnapshot {
  resources: {
    cpuPercent: number;
    memPercent: number;
  };
  project: {
    slug?: string;
    repoSlug?: string | null;
    trunkSha?: string;
  };
  judgment: {
    openPrs: SlackOpenPrItem[];
    pendingProposals: SlackPendingProposalItem[];
    unresolvedGateFailures: number | null;
  };
  plan: PlanStatusSummary | null;
  agentAndSignals: {
    activeDispatches: SlackActiveDispatchItem[];
    queuedCount: number;
    paused: boolean;
    lastHarvestAt: string | null;
    lastPolledAt: string | null;
    outboxPendingCount: number | null;
    outboxUncertainCount: number | null;
  };
}

export interface SlackDriftItem {
  featureId?: string;
  phaseId?: string;
  status: "CLEAN" | "DRIFTED" | "MISSING_FROM_GRAPH" | "MISSING_FROM_SPECS";
  reason?: string;
}

export interface SlackFormatOptions {
  metadataOnly: boolean;
  maxBlockChars?: number;
}

function sectionBlock(text: string): SlackMrkdwnSectionBlock {
  return {
    type: "section",
    text: {
      type: "mrkdwn",
      text,
    },
  };
}

function resolveMaxChars(options?: SlackFormatOptions): number {
  const requested = options?.maxBlockChars ?? SLACK_MRKDWN_TARGET_LIMIT;
  return Math.min(
    Math.max(1, Math.floor(requested)),
    SLACK_MRKDWN_HARD_LIMIT - 1,
  );
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3)}...`;
}

function formatLifecycleRollup(counts: PlanLifecycleCounts): string {
  const parts = [
    `SHIPPED ${counts.SHIPPED}`,
    `IN_PROGRESS ${counts.IN_PROGRESS}`,
    `DEFINED ${counts.DEFINED}`,
    `SPECIFIED ${counts.SPECIFIED}`,
    `PLANNED ${counts.PLANNED}`,
  ];
  if (counts.CLOSED > 0) {
    parts.push(`CLOSED ${counts.CLOSED}`);
  }
  return `• Lifecycle (${counts.total} total): ${parts.join(" · ")}`;
}

function formatPhaseBullet(phase: PlanPhaseSummary): string {
  return `  - \`${phase.id}\`: ${phase.name} (${phase.spEstimate} SP)`;
}

export function clampMrkdwnLines(
  header: string,
  lines: readonly string[],
  maxChars: number = SLACK_MRKDWN_TARGET_LIMIT,
): string {
  const effectiveCap = Math.min(
    Math.max(1, Math.floor(maxChars)),
    SLACK_MRKDWN_HARD_LIMIT - 1,
  );

  if (lines.length === 0) {
    return truncateText(header, effectiveCap);
  }

  const fullText = [header, ...lines].join("\n");
  if (fullText.length <= effectiveCap) {
    return fullText;
  }

  if (header.length >= effectiveCap) {
    return truncateText(header, effectiveCap);
  }

  const kept: string[] = [];
  let currentLength = header.length;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const remainingAfter = lines.length - (i + 1);
    const suffixLen =
      remainingAfter > 0 ? `\n... and ${remainingAfter} more`.length : 0;

    if (currentLength + 1 + line.length + suffixLen <= effectiveCap) {
      kept.push(line);
      currentLength += 1 + line.length;
    } else {
      break;
    }
  }

  const remaining = lines.length - kept.length;
  if (remaining === 0) {
    return truncateText([header, ...kept].join("\n"), effectiveCap);
  }

  const suffix = `... and ${remaining} more`;
  const candidate = [header, ...kept, suffix].join("\n");
  return truncateText(candidate, effectiveCap);
}

export function formatSlackStatusBlocks(
  snapshot: SlackStatusSnapshot,
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[] {
  const maxChars = resolveMaxChars(options);
  const { metadataOnly } = options;

  // Section 1: System Resources & Project (preserves legacy blocks[0].text.text prefix)
  const resourcesHeader = `*System Resources:* CPU ${snapshot.resources.cpuPercent.toFixed(1)}%, MEM ${snapshot.resources.memPercent.toFixed(1)}%`;
  const projectLines: string[] = [];
  if (metadataOnly) {
    if (snapshot.project.slug) {
      projectLines.push(`*Project:* ${snapshot.project.slug}`);
    }
  } else {
    const projectParts: string[] = [];
    if (snapshot.project.slug) {
      projectParts.push(snapshot.project.slug);
    }
    if (snapshot.project.repoSlug) {
      projectParts.push(`(${snapshot.project.repoSlug})`);
    }
    if (snapshot.project.trunkSha) {
      projectParts.push(`\`${snapshot.project.trunkSha}\``);
    }
    if (projectParts.length > 0) {
      projectLines.push(`*Project:* ${projectParts.join(" ")}`);
    }
  }
  const resourcesBlock = sectionBlock(
    clampMrkdwnLines(resourcesHeader, projectLines, maxChars),
  );

  // Section 2: Judgment
  const judgmentLines: string[] = [];
  const { openPrs, pendingProposals, unresolvedGateFailures } =
    snapshot.judgment;
  if (metadataOnly) {
    judgmentLines.push(`• Open PRs awaiting merge: ${openPrs.length}`);
    judgmentLines.push(`• Pending proposals: ${pendingProposals.length}`);
  } else {
    judgmentLines.push(`• Open PRs awaiting merge: ${openPrs.length}`);
    for (const pr of openPrs.slice(0, OPEN_PRS_STATUS_CAP)) {
      const prLabel = pr.prUrl
        ? `<${pr.prUrl}|#${pr.prNumber}>`
        : `#${pr.prNumber}`;
      const phasePart = pr.phaseId ? ` (${pr.phaseId})` : "";
      judgmentLines.push(`  - ${prLabel} \`${pr.featureId}\`${phasePart}`);
    }
    if (openPrs.length > OPEN_PRS_STATUS_CAP) {
      judgmentLines.push(
        `  - ... and ${openPrs.length - OPEN_PRS_STATUS_CAP} more open PRs`,
      );
    }

    judgmentLines.push(`• Pending proposals: ${pendingProposals.length}`);
    for (const prop of pendingProposals.slice(0, PROPOSALS_STATUS_CAP)) {
      const detailPart = prop.detail
        ? `: ${truncateText(prop.detail, PROPOSAL_DETAIL_MAX_CHARS)}`
        : "";
      judgmentLines.push(
        `  - \`${prop.targetPhaseId}\` (${prop.proposalType})${detailPart}`,
      );
    }
    if (pendingProposals.length > PROPOSALS_STATUS_CAP) {
      judgmentLines.push(
        `  - ... and ${pendingProposals.length - PROPOSALS_STATUS_CAP} more proposals`,
      );
    }
  }
  judgmentLines.push(
    `• Unresolved gate failures: ${unresolvedGateFailures === null ? "n/a" : unresolvedGateFailures}`,
  );
  const judgmentBlock = sectionBlock(
    clampMrkdwnLines("*Judgment*", judgmentLines, maxChars),
  );

  // Section 3: Initiatives & Phases
  const planLines: string[] = [];
  if (!snapshot.plan) {
    planLines.push(
      "• Build Plan is empty (not initialized). Run `/gwrk plan sync` to hydrate from specs.",
    );
  } else {
    const {
      lifecycleCounts,
      activePhases,
      readyQueue,
      statusInversions,
      driftCount,
    } = snapshot.plan;
    planLines.push(formatLifecycleRollup(lifecycleCounts));
    planLines.push(
      `• Plan-to-disk drift: ${driftCount === null ? "unavailable" : driftCount}`,
    );

    if (metadataOnly) {
      planLines.push(`• Active phases: ${activePhases.length}`);
      planLines.push(`• Ready queue: ${readyQueue.length}`);
      planLines.push(`• Status inversions: ${statusInversions.length}`);
    } else {
      if (activePhases.length === 0) {
        planLines.push("• Active phases: none");
      } else {
        planLines.push(`• Active phases (${activePhases.length}):`);
        for (const phase of activePhases.slice(0, ACTIVE_PHASES_STATUS_CAP)) {
          planLines.push(formatPhaseBullet(phase));
        }
        if (activePhases.length > ACTIVE_PHASES_STATUS_CAP) {
          planLines.push(
            `  - ... and ${activePhases.length - ACTIVE_PHASES_STATUS_CAP} more active`,
          );
        }
      }

      if (readyQueue.length === 0) {
        planLines.push("• Ready queue: none");
      } else {
        planLines.push(`• Ready queue (${readyQueue.length}):`);
        for (const phase of readyQueue.slice(0, READY_QUEUE_STATUS_CAP)) {
          planLines.push(formatPhaseBullet(phase));
        }
        if (readyQueue.length > READY_QUEUE_STATUS_CAP) {
          planLines.push(
            `  - ... and ${readyQueue.length - READY_QUEUE_STATUS_CAP} more ready`,
          );
        }
      }

      if (statusInversions.length === 0) {
        planLines.push("• Status inversions: 0");
      } else {
        planLines.push(`• Status inversions (${statusInversions.length}):`);
        for (const inv of statusInversions.slice(0, INVERSIONS_STATUS_CAP)) {
          planLines.push(
            `  - \`${inv.phaseId}\` blocked by ${inv.blockedBy.join(", ")}`,
          );
        }
        if (statusInversions.length > INVERSIONS_STATUS_CAP) {
          planLines.push(
            `  - ... and ${statusInversions.length - INVERSIONS_STATUS_CAP} more inversions`,
          );
        }
      }
    }
  }
  const initiativesBlock = sectionBlock(
    clampMrkdwnLines("*Initiatives & Phases*", planLines, maxChars),
  );

  // Section 4: Agent & Signals
  const {
    activeDispatches,
    queuedCount,
    paused,
    lastHarvestAt,
    lastPolledAt,
    outboxPendingCount,
    outboxUncertainCount,
  } = snapshot.agentAndSignals;
  const signalLines: string[] = [
    `• Dispatches: ${activeDispatches.length} active · ${queuedCount} queued · queue ${paused ? "paused" : "running"}`,
  ];
  if (!metadataOnly && activeDispatches.length > 0) {
    for (const dispatch of activeDispatches.slice(
      0,
      ACTIVE_DISPATCHES_STATUS_CAP,
    )) {
      signalLines.push(
        `  - \`${dispatch.featureId}\` (${dispatch.phaseId}): ${dispatch.status}`,
      );
    }
    if (activeDispatches.length > ACTIVE_DISPATCHES_STATUS_CAP) {
      signalLines.push(
        `  - ... and ${activeDispatches.length - ACTIVE_DISPATCHES_STATUS_CAP} more active`,
      );
    }
  }
  signalLines.push(`• Last harvest: ${lastHarvestAt ?? "none"}`);
  signalLines.push(`• Last poll: ${lastPolledAt ?? "none"}`);
  signalLines.push(
    `• Outbox delivery: ${outboxPendingCount === null ? "n/a" : outboxPendingCount} pending · ${outboxUncertainCount === null ? "n/a" : outboxUncertainCount} uncertain`,
  );
  const agentBlock = sectionBlock(
    clampMrkdwnLines("*Agent & Signals*", signalLines, maxChars),
  );

  return [resourcesBlock, judgmentBlock, initiativesBlock, agentBlock];
}

export function formatSlackPlanStatusBlocks(
  summary: PlanStatusSummary,
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[] {
  const maxChars = resolveMaxChars(options);
  const lines: string[] = [
    formatLifecycleRollup(summary.lifecycleCounts),
    `• Pending proposals: ${summary.pendingProposalCount}`,
    `• Plan-to-disk drift: ${summary.driftCount === null ? "unavailable" : summary.driftCount}`,
    `• Ready queue: ${summary.readyQueue.length}`,
    `• Status inversions: ${summary.statusInversions.length}`,
  ];

  if (options.metadataOnly) {
    lines.push(`• Active phases: ${summary.activePhases.length}`);
  } else if (summary.activePhases.length === 0) {
    lines.push("• Active phases: none");
  } else {
    lines.push(`• Active phases (${summary.activePhases.length}):`);
    for (const phase of summary.activePhases) {
      lines.push(formatPhaseBullet(phase));
    }
  }

  return [
    sectionBlock(clampMrkdwnLines("*Build Plan Status*", lines, maxChars)),
  ];
}

export function formatSlackPlanNextBlocks(
  readyQueue: readonly PlanPhaseSummary[],
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[] {
  const maxChars = resolveMaxChars(options);
  const lines: string[] = [];

  if (readyQueue.length === 0) {
    lines.push(
      "No ready phases right now. All phases are shipped, in progress, or blocked.",
    );
  } else if (options.metadataOnly) {
    const totalSp = readyQueue.reduce((sum, p) => sum + p.spEstimate, 0);
    lines.push(`• Ready phases: ${readyQueue.length}`);
    lines.push(`• Estimated total SP: ${totalSp}`);
  } else {
    for (let i = 0; i < readyQueue.length; i++) {
      const phase = readyQueue[i];
      lines.push(
        `${i + 1}. \`${phase.id}\`: ${phase.name} (${phase.spEstimate} SP)`,
      );
    }
  }

  return [
    sectionBlock(
      clampMrkdwnLines("*Build Plan: Ready Queue*", lines, maxChars),
    ),
  ];
}

export function formatSlackPlanWavesBlocks(
  waves: ReadonlyArray<readonly PlanPhaseSummary[]>,
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[] {
  const maxChars = resolveMaxChars(options);
  const lines: string[] = [];

  if (waves.length === 0) {
    lines.push("No remaining execution waves.");
  } else if (options.metadataOnly) {
    lines.push(`• Remaining waves: ${waves.length}`);
    for (let i = 0; i < waves.length; i++) {
      const wave = waves[i];
      const waveSp = wave.reduce((sum, p) => sum + p.spEstimate, 0);
      lines.push(`• Wave ${i + 1}: ${wave.length} phase(s) (${waveSp} SP)`);
    }
  } else {
    for (let i = 0; i < waves.length; i++) {
      const wave = waves[i];
      const waveSp = wave.reduce((sum, p) => sum + p.spEstimate, 0);
      lines.push(`*Wave ${i + 1}* (${wave.length} phase(s), ${waveSp} SP)`);
      for (const phase of wave) {
        lines.push(formatPhaseBullet(phase));
      }
    }
  }

  return [
    sectionBlock(
      clampMrkdwnLines("*Build Plan: Execution Waves*", lines, maxChars),
    ),
  ];
}

export function formatSlackPlanCriticalBlocks(
  input: {
    path: readonly PlanPhaseSummary[];
    warnings: readonly string[];
  },
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[] {
  const maxChars = resolveMaxChars(options);
  const totalSp = input.path.reduce((sum, p) => sum + p.spEstimate, 0);
  const lines: string[] = [];

  if (input.path.length === 0) {
    lines.push("No remaining phases on the critical path.");
  } else if (options.metadataOnly) {
    lines.push(`• Critical path length: ${input.path.length} phase(s)`);
    lines.push(`• Total estimated SP: ${totalSp}`);
    if (input.warnings.length > 0) {
      lines.push(`• Estimate warnings: ${input.warnings.length}`);
    }
  } else {
    lines.push(`• Phases: ${input.path.length} · Total SP: ${totalSp}`);
    for (let i = 0; i < input.path.length; i++) {
      const phase = input.path[i];
      lines.push(
        `${i + 1}. \`${phase.id}\`: ${phase.name} (${phase.spEstimate} SP)`,
      );
    }
    if (input.warnings.length > 0) {
      lines.push(`*Warnings (${input.warnings.length}):*`);
      for (const warning of input.warnings) {
        lines.push(`  - ${warning}`);
      }
    }
  }

  return [
    sectionBlock(
      clampMrkdwnLines("*Build Plan: Critical Path*", lines, maxChars),
    ),
  ];
}

export function formatSlackPlanVerifyBlocks(
  input: {
    checkoutVerified: boolean;
    drift: readonly SlackDriftItem[];
    statusInversions: readonly PlanStatusInversion[];
  },
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[] {
  const maxChars = resolveMaxChars(options);
  const nonCleanDrift = input.drift.filter((item) => item.status !== "CLEAN");
  const lines: string[] = [];

  if (!input.checkoutVerified) {
    lines.push(
      ":warning: Verified checkout is unavailable; disk drift verification was skipped.",
    );
  }

  if (options.metadataOnly) {
    if (input.checkoutVerified) {
      lines.push(`• Drift discrepancies: ${nonCleanDrift.length}`);
      if (nonCleanDrift.length > 0) {
        const byStatus = new Map<string, number>();
        for (const item of nonCleanDrift) {
          byStatus.set(item.status, (byStatus.get(item.status) ?? 0) + 1);
        }
        for (const [status, count] of byStatus.entries()) {
          lines.push(`  - ${status}: ${count}`);
        }
      }
    }
    lines.push(`• Status inversions: ${input.statusInversions.length}`);
    if (
      input.checkoutVerified &&
      nonCleanDrift.length === 0 &&
      input.statusInversions.length === 0
    ) {
      lines.push("• Verdict: Clean (no drift or status inversions).");
    }
  } else {
    if (input.checkoutVerified) {
      if (nonCleanDrift.length === 0) {
        lines.push("• Disk drift: Clean (0 discrepancies)");
      } else {
        lines.push(`• Disk drift (${nonCleanDrift.length}):`);
        for (const item of nonCleanDrift) {
          const target = item.phaseId ?? item.featureId ?? "unknown";
          const reasonPart = item.reason ? `: ${item.reason}` : "";
          lines.push(`  - [${item.status}] \`${target}\`${reasonPart}`);
        }
      }
    }

    if (input.statusInversions.length === 0) {
      lines.push("• Status inversions: 0");
    } else {
      lines.push(`• Status inversions (${input.statusInversions.length}):`);
      for (const inv of input.statusInversions) {
        lines.push(
          `  - \`${inv.phaseId}\` blocked by ${inv.blockedBy.join(", ")}`,
        );
      }
    }
  }

  return [
    sectionBlock(
      clampMrkdwnLines("*Build Plan: Verification*", lines, maxChars),
    ),
  ];
}

export function formatSlackPlanSyncBlocks(
  sync: PlanSyncCounts,
  options: SlackFormatOptions,
): SlackMrkdwnSectionBlock[] {
  const maxChars = resolveMaxChars(options);
  const lines: string[] = [
    `• Synced: ${sync.added.length} added · ${sync.skipped.length} skipped · ${sync.phasesInserted} phases inserted`,
    `• Updated: ${sync.pruned.length} pruned · ${sync.reconciled.length} reconciled`,
  ];

  if (!options.metadataOnly) {
    if (sync.added.length > 0) {
      lines.push("• Added:");
      for (const id of sync.added) {
        lines.push(`  - \`${id}\``);
      }
    }
    if (sync.pruned.length > 0) {
      lines.push("• Pruned:");
      for (const id of sync.pruned) {
        lines.push(`  - \`${id}\``);
      }
    }
    if (sync.reconciled.length > 0) {
      lines.push("• Reconciled:");
      for (const entry of sync.reconciled) {
        lines.push(`  - ${entry}`);
      }
    }
  }

  return [
    sectionBlock(clampMrkdwnLines("*Build Plan: Sync*", lines, maxChars)),
  ];
}
