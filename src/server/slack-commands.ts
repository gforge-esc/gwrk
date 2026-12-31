/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { KnownBlock } from "@slack/types";
import type Database from "better-sqlite3";
import {
  scopedFeatureDirectory,
  scopedFeaturePath,
  scopedSpecsDirectory,
} from "../adapters/filesystem/scoped-feature.js";
import { repositoryGitEnv } from "../adapters/git/process-env.js";
import { verifyEnrolledCheckout } from "../adapters/git/project-id.js";
import type { ProjectRoutingService } from "../application/project-routing/index.js";
import { findOpenPr, listOpenPrs, listRuns } from "../db/runs.js";
import {
  buildDecisionsUrl,
  buildInitiativeDetailUrl,
  buildProjectOverviewUrl,
  buildSignalsUrl,
} from "../domain/deep-links.js";
import { normalizeGitRemoteSlug } from "../domain/project-id.js";
import type {
  DeliveryRecipient,
  EnrolledProject,
} from "../domain/project-registry.js";
import { resolveProjectSlackRecipient } from "../domain/slack-delivery.js";
import {
  parseProjectSelector,
  requiredAccessForSlackCommand,
} from "../domain/slack-routing.js";
import {
  type PlanLifecycleCounts,
  type PlanPhaseSummary,
  type PlanStatusSummary,
  type SlackInitiativeSummaryItem,
  type SlackPendingProposalItem,
  type SlackStatusInitiativesPreview,
  clampMrkdwnLines,
  formatSlackFeatureStatusBlocks,
  formatSlackPlanCriticalBlocks,
  formatSlackPlanFeaturesBlocks,
  formatSlackPlanNextBlocks,
  formatSlackPlanStatusBlocks,
  formatSlackPlanSyncBlocks,
  formatSlackPlanVerifyBlocks,
  formatSlackPlanWavesBlocks,
  formatSlackStatusBlocks,
} from "../domain/slack-status.js";
import { DriftDetector } from "../engine/drift-detector.js";
import { PlanSolver } from "../engine/plan-solver.js";
import { PlanStore } from "../engine/plan-store.js";
import type { OperationsStorePort } from "../ports/operations-port.js";
import type { VcsProjectPort } from "../ports/vcs-port.js";
import { detectDefaultBranch, syncTrunkForHarvestAsync } from "../utils/git.js";
import { resolveProjectId } from "../utils/project-id.js";
import {
  type DeferDispatchDrain,
  DispatchIntakeError,
  type DispatchQueue,
} from "./dispatch.js";
import type { GitManager } from "./git-manager.js";
import type { SystemMonitor } from "./monitor.js";
import {
  collectProjectPlanSummary,
  hydratePlanStoreIfEmpty,
  readShortTrunkSha,
  syncPlanStoreFromCheckout,
} from "./plan-sync.js";
import { launchDetachedGwrk } from "./slack-launch.js";
import type { DispatchRecord } from "./types.js";

interface SlackBlockKit {
  blocks: KnownBlock[];
  response_type: "ephemeral" | "in_channel";
  thread_ts?: string;
}

export interface CommandContext {
  userId: string;
  channelId: string;
  projectRoot: string;
  verifiedCheckoutRoot?: string;
  buildServerUrl: string;
  queue: DispatchQueue;
  deferDispatchDrain?: DeferDispatchDrain;
  queueProjectId?: string;
  monitor: SystemMonitor;
  git: GitManager;
  workspaceId?: string;
  threadTs?: string;
  messageTs?: string;
  projectId?: string;
  projectSlug?: string;
  projectRepository?: string;
  enrolledProject?: EnrolledProject;
  recipient?: DeliveryRecipient;
  routingService?: ProjectRoutingService;
  vcs?: VcsProjectPort;
  db?: Database.Database;
  portalOrigin?: string;
  operationsStore?: Pick<OperationsStorePort, "getOperationsStatus"> &
    Partial<Pick<OperationsStorePort, "getHarvestCursor">>;
}

export function supportsMultiProjectDispatch(
  queue: Pick<DispatchQueue, "supportsMultiProjectDispatch"> | undefined,
): boolean {
  return queue?.supportsMultiProjectDispatch?.() === true;
}

function isSharedMultiProjectQueue(
  queue:
    | Pick<
        DispatchQueue,
        | "isSharedMultiProjectQueue"
        | "supportsMultiProjectDispatch"
        | "getRegistry"
      >
    | undefined,
): boolean {
  if (typeof queue?.isSharedMultiProjectQueue === "function") {
    return queue.isSharedMultiProjectQueue();
  }
  return (
    supportsMultiProjectDispatch(queue) &&
    (queue?.getRegistry?.()?.listProjects().length ?? 0) > 1
  );
}

function ephemeralWarning(text: string): SlackBlockKit {
  return {
    response_type: "ephemeral",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text,
        },
      },
    ],
  };
}

function resolveDispatchCommandRecipient(
  featureId: string,
  context: CommandContext,
):
  | { ok: true; recipient?: DeliveryRecipient }
  | { ok: false; response: SlackBlockKit } {
  if (!context.routingService) {
    return { ok: true, recipient: context.recipient };
  }
  if (!context.projectId) {
    return {
      ok: false,
      response: ephemeralWarning(
        ":warning: Authorized project identity is required before dispatching.",
      ),
    };
  }

  const isDirectMessage = Boolean(context.channelId?.startsWith("D"));
  const enrolled = context.enrolledProject;
  const enrolledProjects = context.queue?.getRegistry?.()?.listProjects();

  if (isDirectMessage) {
    const slackBinding = enrolled?.slack;
    if (
      !enrolled ||
      !slackBinding?.channelId ||
      !context.workspaceId ||
      slackBinding.workspaceId !== context.workspaceId
    ) {
      return {
        ok: false,
        response: ephemeralWarning(
          ":warning: This project has no bound Slack channel for dispatch notifications. Run the command in the project's bound Slack channel.",
        ),
      };
    }
    const storedThread = context.routingService.getFeatureThread(
      context.projectId,
      featureId,
    );
    const check = resolveProjectSlackRecipient({
      project: enrolled,
      enrolledProjects,
      storedThread,
      recipient: {
        projectId: context.projectId,
        surface: "slack",
        workspaceId: context.workspaceId,
        channelId: slackBinding.channelId,
        actorUserId: context.userId,
      },
    });
    if (!check.ok || !check.recipient) {
      return {
        ok: false,
        response: ephemeralWarning(
          `:warning: ${!check.ok ? check.message : "Could not resolve the project Slack channel."}`,
        ),
      };
    }
    return { ok: true, recipient: check.recipient };
  }

  if (
    !context.recipient ||
    context.recipient.projectId !== context.projectId ||
    !context.recipient.channelId
  ) {
    return {
      ok: false,
      response: ephemeralWarning(
        ":warning: Delivery recipient does not match the authorized project.",
      ),
    };
  }

  if (enrolled) {
    const storedThread = !context.recipient.opsOnly
      ? context.routingService.getFeatureThread(context.projectId, featureId)
      : null;
    const check = resolveProjectSlackRecipient({
      project: enrolled,
      enrolledProjects,
      storedThread,
      recipient: context.recipient,
      opsOnly: Boolean(context.recipient.opsOnly),
    });
    if (!check.ok) {
      return {
        ok: false,
        response: ephemeralWarning(`:warning: ${check.message}`),
      };
    }
    return { ok: true, recipient: check.recipient ?? context.recipient };
  }

  return { ok: true, recipient: context.recipient };
}

function submitCommandDispatch(
  featureId: string,
  phaseId: string,
  context: CommandContext,
):
  | {
      ok: true;
      operationId?: string;
      deduplicated?: boolean;
      status?: string;
      notificationChannelId?: string;
    }
  | { ok: false; response: SlackBlockKit } {
  const recipientResolution = resolveDispatchCommandRecipient(
    featureId,
    context,
  );
  if (!recipientResolution.ok) {
    return recipientResolution;
  }

  const hasMultiProjectQueue = supportsMultiProjectDispatch(context.queue);
  const isStartupQueueProject =
    !context.routingService ||
    (Boolean(context.projectId) &&
      context.projectId === context.queueProjectId);

  if (hasMultiProjectQueue) {
    try {
      const receipt = context.queue.accept(
        {
          projectId: context.projectId,
          featureId,
          phaseId,
          recipient: recipientResolution.recipient,
        },
        { deferDrain: context.deferDispatchDrain },
      );
      if (!receipt) {
        return {
          ok: false,
          response: ephemeralWarning(
            ":warning: The dispatch queue is unavailable for this project.",
          ),
        };
      }
      return {
        ok: true,
        operationId: receipt.operationId,
        deduplicated: receipt.deduplicated,
        status: receipt.status,
        notificationChannelId: recipientResolution.recipient?.channelId,
      };
    } catch (error) {
      if (error instanceof DispatchIntakeError) {
        return {
          ok: false,
          response: ephemeralWarning(`:warning: ${error.message}`),
        };
      }
      throw error;
    }
  }

  if (!isStartupQueueProject) {
    return {
      ok: false,
      response: ephemeralWarning(
        ":warning: The dispatch queue is unavailable for this project.",
      ),
    };
  }

  try {
    const record = context.queue.enqueue({ featureId, phaseId });
    return {
      ok: true,
      operationId: record?.operationId ?? record?.id,
      deduplicated: record?.deduplicated,
      status: record?.status,
      notificationChannelId: recipientResolution.recipient?.channelId,
    };
  } catch (error) {
    if (error instanceof DispatchIntakeError) {
      return {
        ok: false,
        response: ephemeralWarning(`:warning: ${error.message}`),
      };
    }
    throw error;
  }
}

export type SlashCommandHandler = (
  args: string[],
  context: CommandContext,
) => Promise<SlackBlockKit>;

const scopedFeatureUnavailable =
  "Feature is unavailable inside this project's checkout.";

const OPEN_STAGE_PRIORITY: Record<string, number> = {
  IN_PROGRESS: 0,
  DEFINED: 1,
  SPECIFIED: 2,
  PLANNED: 3,
};

const ALL_STAGE_PRIORITY: Record<string, number> = {
  IN_PROGRESS: 0,
  DEFINED: 1,
  SPECIFIED: 2,
  PLANNED: 3,
  SHIPPED: 4,
  DONE: 4,
  VERIFIED: 4,
  CLOSED: 5,
};

const TERMINAL_FEATURE_STATUSES = new Set([
  "SHIPPED",
  "DONE",
  "VERIFIED",
  "CLOSED",
]);

const SHIPPED_STATUSES = new Set(["SHIPPED", "DONE", "VERIFIED"]);

function extractFeatureNumericPrefix(id: string): number | null {
  const match = /^(\d+)/.exec(id);
  return match ? Number.parseInt(match[1], 10) : null;
}

function compareFeatureIdsDescending(a: string, b: string): number {
  const numA = extractFeatureNumericPrefix(a);
  const numB = extractFeatureNumericPrefix(b);
  if (numA !== null && numB !== null && numA !== numB) {
    return numB - numA;
  }
  return b.localeCompare(a);
}

function countPlanLifecycleStatuses(
  features: ReadonlyArray<{ status: string }>,
): PlanLifecycleCounts {
  const counts: PlanLifecycleCounts = {
    SHIPPED: 0,
    IN_PROGRESS: 0,
    DEFINED: 0,
    SPECIFIED: 0,
    PLANNED: 0,
    CLOSED: 0,
    total: features.length,
  };
  for (const feature of features) {
    if (SHIPPED_STATUSES.has(feature.status)) {
      counts.SHIPPED++;
    } else if (feature.status === "IN_PROGRESS") {
      counts.IN_PROGRESS++;
    } else if (feature.status === "DEFINED") {
      counts.DEFINED++;
    } else if (feature.status === "SPECIFIED") {
      counts.SPECIFIED++;
    } else if (feature.status === "CLOSED") {
      counts.CLOSED++;
    } else {
      counts.PLANNED++;
    }
  }
  return counts;
}

function buildOrderedInitiatives(
  features: ReadonlyArray<{
    id: string;
    name: string;
    status: string;
    sp_total: number;
    phases: ReadonlyArray<{ status: string }>;
  }>,
  stage: "open" | "all",
): SlackInitiativeSummaryItem[] {
  const filtered =
    stage === "open"
      ? features.filter((f) => !TERMINAL_FEATURE_STATUSES.has(f.status))
      : [...features];
  const priorities =
    stage === "open" ? OPEN_STAGE_PRIORITY : ALL_STAGE_PRIORITY;

  filtered.sort((a, b) => {
    const rankA = priorities[a.status] ?? 4;
    const rankB = priorities[b.status] ?? 4;
    if (rankA !== rankB) return rankA - rankB;
    return compareFeatureIdsDescending(a.id, b.id);
  });

  return filtered.map((f) => ({
    id: f.id,
    name: f.name,
    status: f.status,
    spTotal: f.sp_total,
    shippedPhases: f.phases.filter((p) => SHIPPED_STATUSES.has(p.status))
      .length,
    totalPhases: f.phases.length,
  }));
}

function collectRecentShippedIds(
  features: ReadonlyArray<{ id: string; status: string }>,
): string[] {
  return features
    .filter((f) => SHIPPED_STATUSES.has(f.status))
    .map((f) => f.id)
    .sort(compareFeatureIdsDescending);
}

function hasCheckoutSymlinkEscape(
  projectRoot: string,
  featureInput: string,
): boolean {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(featureInput)) return true;

  const specs = scopedSpecsDirectory(projectRoot);
  if (!specs) {
    try {
      fs.lstatSync(path.join(projectRoot, "specs"));
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }

  if (scopedFeatureDirectory(projectRoot, featureInput)) {
    return false;
  }

  try {
    const exactStat = fs.lstatSync(path.join(specs, featureInput));
    if (!exactStat.isFile()) {
      return true;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
  }

  const prefix = /^\d+$/.test(featureInput) ? featureInput : `${featureInput}-`;
  try {
    for (const entry of fs.readdirSync(specs)) {
      if (!entry.startsWith(prefix)) continue;
      try {
        const entryStat = fs.lstatSync(path.join(specs, entry));
        if (entryStat.isFile()) continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        return true;
      }
      if (!scopedFeatureDirectory(projectRoot, entry)) {
        return true;
      }
    }
  } catch {
    return true;
  }

  return false;
}

interface ParsedAdrIndexRow {
  id: string;
  scope: string;
  status: string;
  constraint: string;
}

function parseAdrIndexRows(content: string): ParsedAdrIndexRow[] {
  const rows: ParsedAdrIndexRow[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("|") || !line.endsWith("|")) continue;
    const cells = line
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());
    if (cells.length < 4) continue;
    const [id, scope, status, ...constraintParts] = cells;
    if (!/^ADR-\d+$/i.test(id)) continue;
    rows.push({
      id: id.toUpperCase(),
      scope,
      status,
      constraint: constraintParts.join(" | "),
    });
  }
  return rows;
}

function truncateInlineText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3)}...`;
}

function formatAdrListText(
  content: string,
  options: {
    metadataOnly: boolean;
    portalOrigin?: string;
    projectSlug?: string;
  },
): string {
  const rows = parseAdrIndexRows(content);
  if (rows.length === 0) {
    const decisionsUrl = options.projectSlug
      ? buildDecisionsUrl(options.portalOrigin, options.projectSlug)
      : null;
    if (options.metadataOnly) {
      const lines = [
        "• Decision index is present (redacted under metadata-only policy).",
      ];
      if (decisionsUrl) {
        lines.push(`• <${decisionsUrl}|Open Decisions in Portal>`);
      }
      return clampMrkdwnLines("*Architecture Decisions*", lines, 2900);
    }
    if (!decisionsUrl) {
      return content.slice(0, 2900);
    }
    const footer = `\n• <${decisionsUrl}|Open Decisions in Portal>`;
    const bodyBudget = Math.max(1, 2900 - footer.length);
    return `${content.slice(0, bodyBudget)}${footer}`;
  }

  const proposed = rows.filter((row) => /^proposed\b/i.test(row.status));
  const decided = rows.filter((row) => /^decided\b/i.test(row.status));
  const other = rows.filter(
    (row) =>
      !/^proposed\b/i.test(row.status) && !/^decided\b/i.test(row.status),
  );

  const decisionsUrl = options.projectSlug
    ? buildDecisionsUrl(options.portalOrigin, options.projectSlug, {
        status:
          !options.metadataOnly && proposed.length > 0 ? "Proposed" : undefined,
      })
    : null;

  if (options.metadataOnly) {
    const lines = [
      `• Proposed: ${proposed.length}`,
      `• Decided: ${decided.length}`,
    ];
    if (other.length > 0) {
      lines.push(`• Other: ${other.length}`);
    }
    if (decisionsUrl) {
      lines.push(`• <${decisionsUrl}|Open Decisions in Portal>`);
    }
    return clampMrkdwnLines("*Architecture Decisions*", lines, 2900);
  }

  const lines: string[] = [];
  if (proposed.length > 0) {
    lines.push(`*Proposed (${proposed.length}):*`);
    for (const row of proposed.slice(0, 10)) {
      lines.push(
        `  - \`${row.id}\` (${truncateInlineText(row.scope, 60)}): ${truncateInlineText(row.constraint, 120)}`,
      );
    }
    if (proposed.length > 10) {
      lines.push(`  - ... and ${proposed.length - 10} more proposed`);
    }
    lines.push(`• Ratify: \`/gwrk adr decide ${proposed[0].id}\``);
  } else {
    lines.push("• Proposed: 0");
  }

  if (decided.length > 0) {
    const shownDecided = decided.slice(0, 10).map((row) => `\`${row.id}\``);
    const remainder =
      decided.length > 10 ? ` ... and ${decided.length - 10} more` : "";
    lines.push(
      `• Decided (${decided.length}): ${shownDecided.join(", ")}${remainder}`,
    );
  } else {
    lines.push("• Decided: 0");
  }

  if (other.length > 0) {
    const shownOther = other.slice(0, 5).map((row) => `\`${row.id}\``);
    const remainder =
      other.length > 5 ? ` ... and ${other.length - 5} more` : "";
    lines.push(
      `• Other (${other.length}): ${shownOther.join(", ")}${remainder}`,
    );
  }

  if (decisionsUrl) {
    const footer = `• <${decisionsUrl}|Open Decisions in Portal>`;
    const bodyBudget = Math.max(1, 2900 - footer.length - 1);
    const body = clampMrkdwnLines(
      "*Architecture Decisions*",
      lines,
      bodyBudget,
    );
    return `${body}\n${footer}`;
  }

  return clampMrkdwnLines("*Architecture Decisions*", lines, 2900);
}

function resolveScopedSlackFeature(
  projectRoot: string,
  featureInput: string,
): { featureId: string; directory: string } | undefined {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(featureInput)) return undefined;
  const specs = scopedSpecsDirectory(projectRoot);
  if (!specs) return undefined;

  const exact = scopedFeatureDirectory(projectRoot, featureInput);
  if (exact) return { featureId: featureInput, directory: exact };
  try {
    fs.lstatSync(path.join(specs, featureInput));
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  }

  const prefix = /^\d+$/.test(featureInput) ? featureInput : `${featureInput}-`;
  try {
    let match: { featureId: string; directory: string } | undefined;
    for (const featureId of fs.readdirSync(specs)) {
      if (!featureId.startsWith(prefix)) continue;
      const directory = scopedFeatureDirectory(projectRoot, featureId);
      if (!directory) continue;
      if (match) return undefined;
      match = { featureId, directory };
    }
    return match;
  } catch {
    return undefined;
  }
}

const handlers: Record<string, SlashCommandHandler> = {
  status: async (args, context) => {
    const featureId = args[0];
    const resources = context.monitor.getResources();
    const projectId =
      context.projectId ?? resolveProjectId(context.projectRoot);
    const metadataOnly =
      context.enrolledProject?.notificationPolicy === "metadata-only";
    const hasMultiProjectQueue = supportsMultiProjectDispatch(context.queue);
    const ownsQueue =
      !context.routingService ||
      hasMultiProjectQueue ||
      context.queueProjectId === projectId;

    const blocks: KnownBlock[] = [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*System Resources:* CPU ${resources.cpuPercent.toFixed(1)}%, MEM ${resources.memPercent.toFixed(1)}%${context.projectSlug ? `\n*Project:* \`${context.projectSlug}\`` : ""}`,
        },
      },
    ];

    if (featureId) {
      const checkout = context.routingService
        ? context.verifiedCheckoutRoot
        : context.projectRoot;
      const scopedFeatureEntry = checkout
        ? resolveScopedSlackFeature(checkout, featureId)
        : undefined;
      const refusedEscape = checkout
        ? !scopedFeatureEntry && hasCheckoutSymlinkEscape(checkout, featureId)
        : false;
      let lookupFeatureId = scopedFeatureEntry?.featureId ?? featureId;
      const scopedQueueProjectId = context.routingService
        ? projectId
        : undefined;

      // Read disk ship run manifests inside the confined feature directory
      const scopedFeature = scopedFeatureEntry?.directory;
      const runsDir = scopedFeature
        ? scopedFeaturePath(scopedFeature, ".gwrk", "runs")
        : undefined;
      const diskRunFiles = runsDir
        ? fs
            .readdirSync(runsDir)
            .filter(
              (f) =>
                f.endsWith(".json") &&
                scopedFeaturePath(runsDir, f) !== undefined,
            )
            .sort()
            .reverse()
        : [];

      // Look up PlanStore feature (unless checkout confinement refused a symlink escape or no DB is wired)
      let planFeature:
        | ReturnType<PlanStore["getPlanStatus"]>["features"][number]
        | undefined;
      if (!refusedEscape && context.db) {
        try {
          const store = hydratePlanStoreIfEmpty(
            projectId,
            checkout,
            context.db,
          );
          if (!store.isEmpty()) {
            const planStatus = store.getPlanStatus();
            planFeature = planStatus.features.find(
              (f) => f.id === lookupFeatureId,
            );
            if (!planFeature && !scopedFeatureEntry) {
              const prefix = /^\d+$/.test(lookupFeatureId)
                ? lookupFeatureId
                : `${lookupFeatureId}-`;
              const matches = planStatus.features.filter((f) =>
                f.id.startsWith(prefix),
              );
              if (matches.length === 1) {
                planFeature = matches[0];
              }
            }
            if (planFeature) {
              lookupFeatureId = planFeature.id;
            }
          }
        } catch {
          // Plan DB unavailable — fall back to legacy queue/runs view
        }
      }

      // Check in-memory and durable queue first (live dispatches)
      let featureDispatch: DispatchRecord | null | undefined;
      if (ownsQueue) {
        if (typeof context.queue.getFeatureDispatch === "function") {
          featureDispatch = context.queue.getFeatureDispatch(
            lookupFeatureId,
            scopedQueueProjectId,
          );
        } else {
          const snapshot = scopedQueueProjectId
            ? context.queue.getQueue(scopedQueueProjectId)
            : context.queue.getQueue();
          featureDispatch =
            snapshot.active.find((r) => r.featureId === lookupFeatureId) ??
            snapshot.queued.find((r) => r.featureId === lookupFeatureId) ??
            context.queue.getDispatch(
              lookupFeatureId,
              "",
              undefined,
              scopedQueueProjectId,
            );
        }
      }

      if (planFeature) {
        let openPrs: Array<{
          featureId: string;
          phaseId: string | null;
          prNumber: number;
          prUrl: string | null;
        }> = [];
        try {
          openPrs = listOpenPrs(projectId, context.db)
            .filter((pr) => pr.feature_id === planFeature.id)
            .map((pr) => ({
              featureId: pr.feature_id,
              phaseId: pr.phase_id,
              prNumber: pr.pr_number,
              prUrl: pr.pr_url,
            }));
        } catch {
          // Runs DB unavailable — omit open PRs
        }

        let recentRuns: Array<{
          id?: number;
          phaseId: string | null;
          agentBackend: string | null;
          exitCode: number | null;
          durationS: number | null;
          gateResult: string | null;
          reviewVerdict: string | null;
        }> = [];
        try {
          recentRuns = listRuns(planFeature.id, projectId, context.db)
            .slice(0, 5)
            .map((r) => ({
              id: r.id,
              phaseId: r.phase_id ?? null,
              agentBackend: r.agent_backend ?? null,
              exitCode: r.exit_code ?? null,
              durationS: r.duration_s ?? null,
              gateResult: r.gate_result ?? null,
              reviewVerdict: r.review_verdict ?? null,
            }));
        } catch {
          // Runs DB unavailable — omit recent runs
        }

        const featureBlocks = formatSlackFeatureStatusBlocks(
          {
            resources: {
              cpuPercent: resources.cpuPercent,
              memPercent: resources.memPercent,
            },
            projectSlug: context.projectSlug,
            feature: {
              id: planFeature.id,
              name: planFeature.name,
              status: planFeature.status,
              spTotal: planFeature.sp_total,
            },
            phases: [...planFeature.phases]
              .sort((a, b) => a.seq - b.seq)
              .map((p) => ({
                id: p.id,
                name: p.name,
                status: p.status,
                spEstimate: p.sp_estimate,
              })),
            openPrs,
            recentRuns,
            activeDispatch: featureDispatch
              ? {
                  phaseId: featureDispatch.phaseId,
                  status: featureDispatch.status,
                }
              : null,
            diskRunCount:
              diskRunFiles.length > 0 ? diskRunFiles.length : undefined,
            latestDiskRunFile: diskRunFiles[0] ?? null,
          },
          {
            metadataOnly,
            portalOrigin: context.portalOrigin,
            projectSlug: context.projectSlug,
          },
        );

        return {
          response_type: "ephemeral",
          blocks: featureBlocks,
        };
      }

      if (featureDispatch) {
        blocks.push({
          type: "section",
          text: {
            type: "mrkdwn",
            text: metadataOnly
              ? `*Active dispatch:* ${featureDispatch.status}`
              : `*Feature ${lookupFeatureId}:* ${featureDispatch.status} (${featureDispatch.phaseId})`,
          },
        });
      }

      // Always query SQLite for run history
      let hasRuns = false;
      try {
        const runs = context.db
          ? listRuns(lookupFeatureId, projectId, context.db)
          : listRuns(lookupFeatureId, projectId);
        if (runs.length > 0) {
          hasRuns = true;
          if (metadataOnly) {
            const latest = runs[0];
            const verdictParts: string[] = [];
            if (latest.exit_code !== null && latest.exit_code !== undefined) {
              verdictParts.push(`exit ${latest.exit_code}`);
            }
            if (latest.gate_result) {
              verdictParts.push(`gate ${latest.gate_result}`);
            }
            if (latest.review_verdict) {
              verdictParts.push(`review ${latest.review_verdict}`);
            }
            const text =
              verdictParts.length > 0
                ? `*Recent runs:* ${runs.length}\n• Latest run verdict: ${verdictParts.join(" · ")}`
                : `*Recent runs:* ${runs.length}`;
            blocks.push({
              type: "section",
              text: { type: "mrkdwn", text },
            });
          } else {
            const recent = runs.slice(0, 5);
            let text = `*Recent runs for ${lookupFeatureId}:*`;
            for (const r of recent) {
              const status =
                r.exit_code === 0 ? "✅" : r.exit_code === null ? "🔄" : "❌";
              const phase = r.phase_id || "—";
              const agent = r.agent_backend || "—";
              const dur = r.duration_s != null ? `${r.duration_s}s` : "running";
              const gate = r.gate_result ? ` [${r.gate_result}]` : "";
              text += `\n${status} ${phase} · ${agent} · ${dur}${gate}`;
            }
            blocks.push({
              type: "section",
              text: { type: "mrkdwn", text },
            });
          }
        } else if (!featureDispatch) {
          blocks.push({
            type: "section",
            text: {
              type: "mrkdwn",
              text: metadataOnly
                ? "*No dispatch runs found.*"
                : `*Feature ${lookupFeatureId}:* No dispatch runs found.`,
            },
          });
        }
      } catch {
        // DB not available — fall back to queue-only
      }

      // Also check for spec-local ship runs
      if (diskRunFiles.length > 0) {
        blocks.push({
          type: "section",
          text: {
            type: "mrkdwn",
            text: metadataOnly
              ? `*Ship runs on disk:* ${diskRunFiles.length}`
              : `*Ship runs on disk:* ${diskRunFiles.length} (latest: \`${diskRunFiles[0]}\`)`,
          },
        });
      }

      if (
        !refusedEscape &&
        context.projectSlug &&
        (featureDispatch || hasRuns || diskRunFiles.length > 0)
      ) {
        const legacyUrl = metadataOnly
          ? buildProjectOverviewUrl(context.portalOrigin, context.projectSlug)
          : buildInitiativeDetailUrl(
              context.portalOrigin,
              context.projectSlug,
              lookupFeatureId,
            );
        if (legacyUrl) {
          blocks.push({
            type: "section",
            text: {
              type: "mrkdwn",
              text: `• <${legacyUrl}|${metadataOnly ? "Open Project Overview in Portal" : "Open Initiative in Portal"}>`,
            },
          });
        }
      }
    } else {
      const checkout = context.routingService
        ? context.verifiedCheckoutRoot
        : context.projectRoot;

      let planSummary: PlanStatusSummary | null = null;
      let initiativesPreview: SlackStatusInitiativesPreview | undefined;
      let pendingProposals: SlackPendingProposalItem[] = [];
      try {
        const summary = await collectProjectPlanSummary(
          projectId,
          checkout,
          context.db,
        );
        if (summary) {
          planSummary = summary;
        }
        const store = new PlanStore(projectId, context.db);
        if (!store.isEmpty()) {
          const planStatus = store.getPlanStatus();
          initiativesPreview = {
            openInitiatives: buildOrderedInitiatives(
              planStatus.features,
              "open",
            ),
            recentShippedIds: collectRecentShippedIds(planStatus.features),
          };
        }
        pendingProposals = store
          .listProposals()
          .filter((p) => p.status === "PENDING")
          .map((p) => ({
            id: p.id,
            targetPhaseId: p.target_phase_id,
            proposalType: p.proposal_type,
            detail: p.detail ?? null,
          }));
      } catch {
        // Plan DB not available — render without plan section details
      }

      let openPrs: Array<{
        featureId: string;
        phaseId: string | null;
        prNumber: number;
        prUrl: string | null;
      }> = [];
      try {
        openPrs = listOpenPrs(projectId, context.db).map((pr) => ({
          featureId: pr.feature_id,
          phaseId: pr.phase_id,
          prNumber: pr.pr_number,
          prUrl: pr.pr_url,
        }));
      } catch {
        // Runs DB not available — omit open PRs
      }

      let opsStatus:
        | ReturnType<OperationsStorePort["getOperationsStatus"]>
        | undefined;
      let harvestCursor: ReturnType<
        NonNullable<OperationsStorePort["getHarvestCursor"]>
      > | null = null;
      if (context.operationsStore) {
        try {
          opsStatus = context.operationsStore.getOperationsStatus(projectId);
        } catch {
          // Operations store unavailable
        }
        try {
          harvestCursor =
            context.operationsStore.getHarvestCursor?.(projectId) ?? null;
        } catch {
          // Harvest cursor unavailable
        }
      }

      const queueSnapshot = ownsQueue
        ? hasMultiProjectQueue
          ? context.queue.getQueue(projectId)
          : context.queue.getQueue()
        : undefined;
      const activeDispatches = (queueSnapshot?.active ?? []).map(
        (d: DispatchRecord) => ({
          featureId: d.featureId,
          phaseId: d.phaseId,
          status: d.status,
        }),
      );
      const queuedCount = queueSnapshot
        ? queueSnapshot.queued.length || (opsStatus?.queue.queuedCount ?? 0)
        : (opsStatus?.queue.queuedCount ?? 0);
      const paused = queueSnapshot?.paused ?? false;

      const trunkSha =
        !metadataOnly && checkout ? readShortTrunkSha(checkout) : undefined;

      const statusBlocks = formatSlackStatusBlocks(
        {
          resources: {
            cpuPercent: resources.cpuPercent,
            memPercent: resources.memPercent,
          },
          project: {
            slug: context.projectSlug,
            repoSlug: context.enrolledProject?.repoSlug ?? null,
            trunkSha,
          },
          judgment: {
            openPrs,
            pendingProposals,
            unresolvedGateFailures:
              opsStatus?.harvest.unresolvedGateFailures ?? null,
          },
          plan: planSummary,
          initiativesPreview,
          agentAndSignals: {
            activeDispatches,
            queuedCount,
            paused,
            lastHarvestAt:
              opsStatus?.harvest.lastCompletedAt ??
              harvestCursor?.lastTerminalAt ??
              null,
            lastPolledAt: harvestCursor?.lastPolledAt ?? null,
            outboxPendingCount: opsStatus?.delivery.pendingCount ?? null,
            outboxUncertainCount: opsStatus?.delivery.uncertainCount ?? null,
          },
        },
        {
          metadataOnly,
          portalOrigin: context.portalOrigin,
          projectSlug: context.projectSlug,
        },
      );

      return {
        response_type: "ephemeral",
        blocks: statusBlocks,
      };
    }

    return {
      response_type: "ephemeral",
      blocks,
    };
  },

  plan: async (args, context) => {
    const sub = args[0] || "status";
    const validSubs = new Set([
      "status",
      "features",
      "next",
      "waves",
      "critical",
      "verify",
      "sync",
    ]);
    if (!validSubs.has(sub)) {
      return ephemeralWarning(
        `:warning: Unknown plan subcommand \`${sub}\`. Use: \`status\`, \`features\`, \`next\`, \`waves\`, \`critical\`, \`verify\`, or \`sync\`.`,
      );
    }

    const projectId =
      context.projectId ?? resolveProjectId(context.projectRoot);
    const metadataOnly =
      context.enrolledProject?.notificationPolicy === "metadata-only";
    const checkout = context.routingService
      ? context.verifiedCheckoutRoot
      : context.projectRoot;

    if (sub === "sync") {
      if (!checkout) {
        return ephemeralWarning(
          ":warning: The project checkout is unavailable.",
        );
      }
      const specsDir = scopedSpecsDirectory(checkout);
      if (!specsDir) {
        return ephemeralWarning(
          ":warning: No `specs/` directory found in the enrolled checkout.",
        );
      }
      try {
        const trunkBranch =
          context.enrolledProject?.trunkBranch ??
          detectDefaultBranch(checkout, "develop");
        const trunkSync = await syncTrunkForHarvestAsync(
          checkout,
          trunkBranch,
          repositoryGitEnv(checkout),
        );
        if (trunkSync.status === "failed") {
          return ephemeralWarning(
            `:warning: Trunk sync failed (\`${trunkSync.reason}\`): ${trunkSync.message}`,
          );
        }
        const sync = syncPlanStoreFromCheckout(projectId, checkout, context.db);
        if (!sync) {
          return ephemeralWarning(
            ":warning: No `specs/` directory found in the enrolled checkout.",
          );
        }
        return {
          response_type: "ephemeral",
          blocks: formatSlackPlanSyncBlocks(sync, { metadataOnly }),
        };
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        return ephemeralWarning(`:warning: Error: ${errorMessage}`);
      }
    }

    if (sub === "features") {
      const rawStage = args[1]?.toLowerCase() ?? "open";
      if (rawStage !== "open" && rawStage !== "all") {
        return ephemeralWarning(
          `:warning: Unknown features stage \`${args[1]}\`. Use \`open\` or \`all\`.`,
        );
      }
      const store = hydratePlanStoreIfEmpty(projectId, checkout, context.db);
      if (store.isEmpty()) {
        return ephemeralWarning(
          ":information_source: Build Plan is empty. Run `/gwrk plan sync` or `gwrk plan init` to initialize from `specs/`.",
        );
      }
      const planStatus = store.getPlanStatus();
      const lifecycleCounts = countPlanLifecycleStatuses(planStatus.features);
      const features = buildOrderedInitiatives(planStatus.features, rawStage);
      return {
        response_type: "ephemeral",
        blocks: formatSlackPlanFeaturesBlocks(
          {
            stage: rawStage,
            features,
            lifecycleCounts,
          },
          {
            metadataOnly,
            portalOrigin: context.portalOrigin,
            projectSlug: context.projectSlug,
          },
        ),
      };
    }

    const store = hydratePlanStoreIfEmpty(projectId, checkout, context.db);
    if (store.isEmpty()) {
      return ephemeralWarning(
        ":information_source: Build Plan is empty. Run `/gwrk plan sync` or `gwrk plan init` to initialize from `specs/`.",
      );
    }

    const toPhaseSummary = (p: {
      id: string;
      feature_id: string;
      name: string;
      sp_estimate: number;
    }): PlanPhaseSummary => ({
      id: p.id,
      featureId: p.feature_id,
      name: p.name,
      spEstimate: p.sp_estimate,
    });

    if (sub === "status") {
      const summary = await collectProjectPlanSummary(
        projectId,
        checkout,
        context.db,
      );
      if (!summary) {
        return ephemeralWarning(
          ":information_source: Build Plan is empty. Run `/gwrk plan sync` or `gwrk plan init` to initialize from `specs/`.",
        );
      }
      return {
        response_type: "ephemeral",
        blocks: formatSlackPlanStatusBlocks(summary, { metadataOnly }),
      };
    }

    const planStatus = store.getPlanStatus();
    const allPhases = planStatus.features.flatMap((f) => f.phases);
    const solver = new PlanSolver(
      planStatus.features,
      allPhases,
      planStatus.edges,
    );

    if (sub === "next") {
      const readyQueue = solver.getReadyQueue().map(toPhaseSummary);
      return {
        response_type: "ephemeral",
        blocks: formatSlackPlanNextBlocks(readyQueue, { metadataOnly }),
      };
    }

    if (sub === "waves") {
      try {
        const waves = solver
          .getRemainingWaves()
          .map((wave) => wave.map(toPhaseSummary));
        return {
          response_type: "ephemeral",
          blocks: formatSlackPlanWavesBlocks(waves, { metadataOnly }),
        };
      } catch (error) {
        const message = metadataOnly
          ? "Dependency cycle detected in Build Plan."
          : error instanceof Error
            ? error.message
            : String(error);
        return ephemeralWarning(`:warning: ${message}`);
      }
    }

    if (sub === "critical") {
      try {
        const cpm = solver.getCriticalPath();
        return {
          response_type: "ephemeral",
          blocks: formatSlackPlanCriticalBlocks(
            {
              path: cpm.path.map(toPhaseSummary),
              warnings: cpm.warnings,
            },
            { metadataOnly },
          ),
        };
      } catch (error) {
        const message = metadataOnly
          ? "Dependency cycle detected in Build Plan."
          : error instanceof Error
            ? error.message
            : String(error);
        return ephemeralWarning(`:warning: ${message}`);
      }
    }

    // sub === "verify"
    const statusInversions = solver.getStatusInversions();
    const checkoutVerified = Boolean(checkout);
    const drift =
      checkout && scopedSpecsDirectory(checkout)
        ? new DriftDetector({
            features: planStatus.features,
            phases: allPhases,
          }).verify(checkout)
        : [];
    return {
      response_type: "ephemeral",
      blocks: formatSlackPlanVerifyBlocks(
        {
          checkoutVerified,
          drift,
          statusInversions,
        },
        { metadataOnly },
      ),
    };
  },

  dispatch: async (args, context) => {
    const featureId = args[0];
    const phaseArg = args[1];
    if (!featureId) {
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: ":warning: Feature ID is required. Usage: `/gwrk dispatch <featureId> [phase]`",
            },
          },
        ],
      };
    }

    const resolved = resolveScopedSlackFeature(
      context.projectRoot,
      featureId,
    )?.featureId;
    if (!resolved) {
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `:warning: Error: ${scopedFeatureUnavailable}`,
            },
          },
        ],
      };
    }
    const phaseId = phaseArg
      ? phaseArg.startsWith("phase-")
        ? phaseArg
        : `phase-${phaseArg.padStart(2, "0")}`
      : "phase-01";

    const submission = submitCommandDispatch(resolved, phaseId, context);
    if (!submission.ok) {
      return submission.response;
    }

    const text = submission.deduplicated
      ? `🚀 Dispatch already active for *${resolved}* phase *${phaseId}* (operation \`${submission.operationId}\`, status: \`${submission.status}\`).`
      : `🚀 Dispatching feature *${resolved}* phase *${phaseId}*${submission.operationId ? ` (operation \`${submission.operationId}\`)` : ""}...`;

    return {
      response_type: "in_channel",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text,
          },
        },
      ],
    };
  },

  approve: async (args, context) => {
    const [featureArg, phaseArg] = args;
    if (!featureArg) {
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: ":warning: Feature ID required. Usage: `/gwrk approve <featureId> [phaseId]`",
            },
          },
        ],
      };
    }

    try {
      const resolved = resolveScopedSlackFeature(
        context.projectRoot,
        featureArg,
      )?.featureId;
      if (!resolved) throw new Error(scopedFeatureUnavailable);
      const phaseId = phaseArg
        ? phaseArg.startsWith("phase-")
          ? phaseArg
          : `phase-${phaseArg.padStart(2, "0")}`
        : undefined;
      const projectId =
        context.projectId ?? resolveProjectId(context.projectRoot);

      const pr = findOpenPr(resolved, projectId, phaseId);
      if (!pr) {
        return {
          response_type: "ephemeral",
          blocks: [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `:warning: No open PR found for *${resolved}*${phaseId ? ` phase *${phaseId}*` : ""}`,
              },
            },
          ],
        };
      }

      if (!context.vcs) {
        return {
          response_type: "ephemeral",
          blocks: [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: ":warning: VCS port is required to merge pull requests.",
              },
            },
          ],
        };
      }

      if (!context.projectRepository)
        throw new Error("The authorized project has no enrolled repository.");
      await context.vcs.mergePullRequest(
        context.projectRoot,
        pr.pr_number,
        context.projectRepository,
      );

      return {
        response_type: "in_channel",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `✅ PR #${pr.pr_number} for *${resolved}*${phaseId ? ` phase *${phaseId}*` : ""} merged!`,
            },
          },
        ],
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `:warning: Error: ${errorMessage}`,
            },
          },
        ],
      };
    }
  },

  reject: async (args, context) => {
    const [featureId, phaseId, ...reasonParts] = args;
    const reason = reasonParts.join(" ");
    if (!featureId || !phaseId || !reason) {
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: ":warning: Feature ID, Phase ID, and Reason are required. Usage: `/gwrk reject <featureId> <phaseId> <reason>`",
            },
          },
        ],
      };
    }

    return {
      response_type: "ephemeral",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `❌ *${featureId}* phase *${phaseId}* rejected.\n*Reason:* ${reason}`,
          },
        },
      ],
    };
  },

  pause: async (args, context) => {
    const featureId = args[0];
    if (!featureId) {
      if (isSharedMultiProjectQueue(context.queue)) {
        return ephemeralWarning(
          ":warning: Global queue pause is disabled on shared multi-project queues because project roles cannot pause other enrolled projects. Stop or drain the daemon from the host instead.",
        );
      }
      context.queue.pause();
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: { type: "mrkdwn", text: "⏸️ Dispatch queue paused." },
          },
        ],
      };
    }

    // Logic to pause specific feature
    return {
      response_type: "ephemeral",
      blocks: [
        {
          type: "section",
          text: { type: "mrkdwn", text: `⏸️ Feature *${featureId}* paused.` },
        },
      ],
    };
  },

  pulse: async (args, context) => {
    const { generatePulseReport } = await import("../engine/pulse.js");
    const { loadConfig } = await import("../utils/config.js");

    try {
      const config = loadConfig(context.projectRoot);
      const checkout = fs.realpathSync(context.projectRoot);
      const tracksCheckout = config.pulse?.repos.some((repo) => {
        try {
          return fs.realpathSync(repo) === checkout;
        } catch {
          return false;
        }
      });
      const report = generatePulseReport(
        {
          ...config,
          pulse: { ...config.pulse, repos: tracksCheckout ? [checkout] : [] },
        },
        { specRoots: [checkout] },
      );
      let text = `📊 *Pulse Daily Summary* (${new Date(report.generatedAt).toLocaleDateString()})\n`;
      for (const repo of report.repositories) {
        text += `• *${repo.repoName}*: ${repo.mainLoc} LOC (+${repo.draftLoc} draft)\n`;
      }
      text += `\n*Overall Progress:* ${report.specProgress.totalPlans}/${report.specProgress.totalSpecs} plans ready`;

      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: { type: "mrkdwn", text },
          },
        ],
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `:warning: Error: ${errorMessage}`,
            },
          },
        ],
      };
    }
  },

  effort: async (args, context) => {
    const featureId = args[0];
    const { computeEffort } = await import("../engine/effort.js");
    const { resolveRoleMultipliers } = await import("../engine/roles.js");
    const { extractStories } = await import("../engine/spec-parser.js");
    const { loadConfig } = await import("../utils/config.js");
    const path = await import("node:path");

    try {
      const config = loadConfig(context.projectRoot);
      const roleMultipliers = resolveRoleMultipliers(config);
      const featureDir = featureId
        ? resolveScopedSlackFeature(context.projectRoot, featureId)?.directory
        : undefined;
      if (!featureDir || !scopedFeaturePath(featureDir, "spec.md")) {
        throw new Error(
          "Feature specification is unavailable inside this project's checkout.",
        );
      }

      const stories = extractStories(featureDir);
      const report = computeEffort(stories, roleMultipliers, 1.25);

      const text = `⚖️ *Effort Analysis* for *${featureId || "project"}*\n• Total Story Points: ${report.totalSP}\n• Total Raw Hours: ${report.totalRawHours}\n• Total with Overhead: ${report.totalWithOverhead}h\n• Estimated Days: ${report.totalDays.toFixed(1)}d`;

      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: { type: "mrkdwn", text },
          },
        ],
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `:warning: Error: ${errorMessage}`,
            },
          },
        ],
      };
    }
  },

  logs: async (args, context) =>
    buildSlackLogResponse(args, context.projectRoot, {
      projectId: context.projectId ?? resolveProjectId(context.projectRoot),
      projectSlug: context.projectSlug,
      portalOrigin: context.portalOrigin,
      db: context.db,
      metadataOnly:
        context.enrolledProject?.notificationPolicy === "metadata-only",
    }),

  ship: async (args, context) => {
    const featureArg = args[0];
    const phaseArg = args[1];
    if (!featureArg || !phaseArg) {
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: ":warning: Usage: `/gwrk ship <featureId> <phase>`\nExample: `/gwrk ship 003 1`",
            },
          },
        ],
      };
    }

    const resolved = resolveScopedSlackFeature(
      context.projectRoot,
      featureArg,
    )?.featureId;
    if (!resolved) {
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `:warning: Error: ${scopedFeatureUnavailable}`,
            },
          },
        ],
      };
    }

    const phaseId = phaseArg.startsWith("phase-")
      ? phaseArg
      : `phase-${phaseArg.padStart(2, "0")}`;

    const submission = submitCommandDispatch(resolved, phaseId, context);
    if (!submission.ok) {
      return submission.response;
    }

    const progressNotice =
      context.channelId?.startsWith("D") &&
      submission.notificationChannelId &&
      submission.notificationChannelId !== context.channelId
        ? `Progress will be posted in <#${submission.notificationChannelId}>.`
        : "Progress will be posted here.";
    const text = submission.deduplicated
      ? `🚀 Ship already active for *${resolved}* phase *${phaseId}* (operation \`${submission.operationId}\`, status: \`${submission.status}\`).`
      : `🚀 Dispatching *${resolved}* phase *${phaseId}*${submission.operationId ? ` (operation \`${submission.operationId}\`)` : ""}... ${progressNotice}`;

    return {
      response_type: "in_channel",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text,
          },
        },
      ],
    };
  },

  define: async (args, context) => {
    const featureId = args[0];
    if (!featureId) {
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: ":warning: Feature ID is required. Usage: `/gwrk define <featureId> [spec|plan|tasks|tests]`\nExample: `/gwrk define 003 spec`",
            },
          },
        ],
      };
    }

    // args[1] is optional subcommand: spec|plan|tasks|tests (default: spec)
    const subcommand = args[1] || "spec";
    const validSubs = ["spec", "plan", "tasks", "tests"];
    if (!validSubs.includes(subcommand)) {
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `:warning: Invalid define subcommand: \`${subcommand}\`. Use: spec, plan, tasks, tests`,
            },
          },
        ],
      };
    }

    try {
      const resolved = resolveScopedSlackFeature(
        context.projectRoot,
        featureId,
      )?.featureId;
      if (!resolved) throw new Error(scopedFeatureUnavailable);

      // Spawn gwrk define <sub> <feature> as background process
      const child = spawn("gwrk", ["define", subcommand, resolved], {
        cwd: context.projectRoot,
        detached: true,
        stdio: "ignore",
      });
      child.unref();

      return {
        response_type: "in_channel",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `📋 Dispatching *define ${subcommand}* for *${resolved}*... Progress will be posted here.`,
            },
          },
        ],
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `:warning: Error: ${errorMessage}`,
            },
          },
        ],
      };
    }
  },

  research: async (args, context) => {
    const initiative = args.join(" ").trim();
    if (!initiative) {
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: ":warning: Initiative name or prefix required. Usage: `/gwrk research <initiative>`",
            },
          },
        ],
      };
    }

    const child = spawn("gwrk", ["define", "research", initiative, "--run"], {
      cwd: context.projectRoot,
      detached: true,
      stdio: "ignore",
    });
    child.unref();

    return {
      response_type: "in_channel",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `🔬 Dispatching research initiative *${initiative}*...`,
          },
        },
      ],
    };
  },

  adr: async (args, context) => {
    const sub = args[0] || "list";

    if (sub === "list") {
      const indexPath = scopedFeaturePath(
        context.projectRoot,
        ".gwrk",
        "decisions",
        "index.md",
      );
      if (!indexPath) {
        return {
          response_type: "ephemeral",
          blocks: [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: "No decision index found at `.gwrk/decisions/index.md`. Run `gwrk define adr --reindex`.",
              },
            },
          ],
        };
      }
      const content = fs.readFileSync(indexPath, "utf-8").trim();
      const metadataOnly =
        context.enrolledProject?.notificationPolicy === "metadata-only";
      return {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: formatAdrListText(content, {
                metadataOnly,
                portalOrigin: context.portalOrigin,
                projectSlug: context.projectSlug,
              }),
            },
          },
        ],
      };
    }

    if (sub === "check") {
      try {
        const { adrCommandHandler } = await import("../commands/adr.js");
        const msg = await adrCommandHandler({
          check: true,
          cwd: context.projectRoot,
          verifiedCheckoutRoot:
            context.verifiedCheckoutRoot ?? context.projectRoot,
        });
        return {
          response_type: "ephemeral",
          blocks: [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `✅ ${msg}`,
              },
            },
          ],
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          response_type: "ephemeral",
          blocks: [
            { type: "section", text: { type: "mrkdwn", text: `⚠️ ${msg}` } },
          ],
        };
      }
    }

    if (sub === "decide") {
      const adrId = args[1];
      if (!adrId) {
        return {
          response_type: "ephemeral",
          blocks: [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: ":warning: ADR ID required. Usage: `/gwrk adr decide ADR-010`",
              },
            },
          ],
        };
      }
      try {
        const { adrCommandHandler } = await import("../commands/adr.js");
        const msg = await adrCommandHandler({
          target: adrId,
          decide: true,
          cwd: context.projectRoot,
          verifiedCheckoutRoot: context.verifiedCheckoutRoot,
        });
        return {
          response_type: "in_channel",
          blocks: [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `🏛️ ${msg}`,
              },
            },
          ],
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          response_type: "ephemeral",
          blocks: [
            {
              type: "section",
              text: { type: "mrkdwn", text: `:warning: ${msg}` },
            },
          ],
        };
      }
    }

    if (sub === "record") {
      const title = args.slice(1).join(" ").trim();
      if (!title) {
        return {
          response_type: "ephemeral",
          blocks: [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: ":warning: Title required. Usage: `/gwrk adr record <title>`",
              },
            },
          ],
        };
      }
      try {
        const { resolveAdrAuthoringScope } = await import(
          "../engine/adr-scaffold.js"
        );
        const scope = await resolveAdrAuthoringScope(
          context.projectRoot,
          context.verifiedCheckoutRoot ?? context.projectRoot,
        );
        await launchDetachedGwrk(
          ["define", "adr", title, "--run"],
          scope.projectRoot,
          {
            ...process.env,
            GWRK_ADR_CHECKOUT_ROOT: scope.verifiedCheckoutRoot,
          },
        );
      } catch (error) {
        return {
          response_type: "ephemeral",
          blocks: [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `:warning: ${error instanceof Error ? error.message : String(error)}`,
              },
            },
          ],
        };
      }
      return {
        response_type: "in_channel",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `🏛️ Dispatching ADR authoring for *${title}*...`,
            },
          },
        ],
      };
    }

    return {
      response_type: "ephemeral",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `:warning: Unknown adr subcommand \`${sub}\`. Use: \`list\`, \`check\`, \`decide <ADR-NNN>\`, or \`record <title>\`.`,
          },
        },
      ],
    };
  },
};

export function buildSlackLogResponse(
  args: string[],
  projectRoot: string,
  options: {
    exactFeature?: boolean;
    projectId?: string;
    projectSlug?: string;
    portalOrigin?: string;
    db?: Database.Database;
    metadataOnly?: boolean;
  } = {},
): SlackBlockKit {
  const [featureId, phaseId] = args;
  if (!featureId) {
    return {
      response_type: "ephemeral",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: ":warning: Feature ID is required. Usage: `/gwrk logs <featureId> [phaseId]`",
          },
        },
      ],
    };
  }

  // Read ship run JSON files from specs/<feature>/.gwrk/runs/
  const resolvedFeature = options.exactFeature
    ? (() => {
        const directory = scopedFeatureDirectory(projectRoot, featureId, {
          exactId: true,
        });
        return directory ? { featureId, directory } : undefined;
      })()
    : resolveScopedSlackFeature(projectRoot, featureId);
  const featureDir = resolvedFeature?.directory;
  const resolvedFeatureId = resolvedFeature?.featureId ?? featureId;
  const runsDir = featureDir
    ? scopedFeaturePath(featureDir, ".gwrk", "runs")
    : undefined;
  if (!runsDir) {
    return {
      response_type: "ephemeral",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: options.metadataOnly
              ? "📋 No ship run logs found."
              : `📋 No ship run logs found for *${featureId}* in \`specs/${featureId}/.gwrk/runs/\``,
          },
        },
      ],
    };
  }

  let files = fs
    .readdirSync(runsDir)
    .filter(
      (f) => f.endsWith(".json") && scopedFeaturePath(runsDir, f) !== undefined,
    )
    .sort()
    .reverse();

  // Filter by phase if provided
  if (phaseId) {
    const phaseNorm = phaseId.startsWith("phase-")
      ? phaseId
      : `phase-${phaseId}`;
    files = files.filter(
      (f) => f.includes(phaseNorm) || f.includes(`_${phaseId}_`),
    );
  }

  if (files.length === 0) {
    return {
      response_type: "ephemeral",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: options.metadataOnly
              ? "📋 No logs found."
              : `📋 No logs found for *${featureId}*${phaseId ? ` phase *${phaseId}*` : ""}`,
          },
        },
      ],
    };
  }

  // Read the most recent log
  const latestFile = files[0];
  const blocks: KnownBlock[] = [];

  try {
    const logPath = scopedFeaturePath(runsDir, latestFile);
    if (!logPath)
      throw new Error("Log file is outside the authorized feature.");
    const content = fs.readFileSync(logPath, "utf-8");
    const run = JSON.parse(content);

    const status =
      run.exit_code === 0
        ? "✅ PASS"
        : run.exit_code
          ? "❌ FAIL"
          : "🔄 IN PROGRESS";
    let text: string;
    if (options.metadataOnly) {
      text = "📋 *Latest run log*\n";
      text += `*Status:* ${status}\n`;
      if (run.duration_s != null) text += `*Duration:* ${run.duration_s}s\n`;
      if (run.gate_result) text += `*Gate:* ${run.gate_result}\n`;
      if (run.review_verdict) text += `*Review:* ${run.review_verdict}\n`;
      const signalsUrl = options.projectSlug
        ? buildSignalsUrl(options.portalOrigin, options.projectSlug)
        : null;
      if (signalsUrl) {
        text += `• <${signalsUrl}|Open Signals in Portal>`;
      }
    } else {
      text = `📋 *Latest log: ${latestFile}*\n`;
      text += `*Status:* ${status}\n`;
      if (run.feature_id) text += `*Feature:* ${run.feature_id}\n`;
      if (run.phase_id) text += `*Phase:* ${run.phase_id}\n`;
      if (run.agent_backend) text += `*Agent:* ${run.agent_backend}\n`;
      if (run.duration_s != null) text += `*Duration:* ${run.duration_s}s\n`;
      if (run.gate_result) text += `*Gate:* ${run.gate_result}\n`;
      if (run.review_verdict) text += `*Review:* ${run.review_verdict}\n`;

      const targetFeatureId =
        typeof run.feature_id === "string" && run.feature_id.length > 0
          ? run.feature_id
          : resolvedFeatureId;
      let latestRunId: number | undefined;
      if (options.projectId) {
        try {
          const dbRuns = options.db
            ? listRuns(targetFeatureId, options.projectId, options.db)
            : listRuns(targetFeatureId, options.projectId);
          const runPhase =
            typeof run.phase_id === "string" ? run.phase_id : undefined;
          const matched =
            (runPhase
              ? dbRuns.find((r) => r.phase_id === runPhase && r.id != null)
              : undefined) ?? dbRuns.find((r) => r.id != null);
          latestRunId = matched?.id;
        } catch {
          // SQLite run ID resolution is best-effort
        }
      }
      const detailUrl = options.projectSlug
        ? buildInitiativeDetailUrl(
            options.portalOrigin,
            options.projectSlug,
            targetFeatureId,
            { run: latestRunId },
          )
        : null;
      if (detailUrl) {
        text += `• <${detailUrl}|Open Run in Portal>`;
      }
    }

    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text },
    });

    if (files.length > 1) {
      blocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `${files.length} total runs. Showing latest.`,
          },
        ],
      });
    }
  } catch {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `📋 *${options.metadataOnly ? "Latest run log" : latestFile}*\n_Could not parse log file._`,
      },
    });
  }

  return {
    response_type: "ephemeral",
    blocks,
  };
}

const featureCommands = new Set([
  "approve",
  "define",
  "dispatch",
  "effort",
  "logs",
  "pause",
  "reject",
  "ship",
  "status",
]);

const queueCommands = new Set(["dispatch", "pause", "ship"]);

const checkoutCommands = new Set([
  "adr",
  "approve",
  "define",
  "dispatch",
  "effort",
  "logs",
  "pulse",
  "research",
  "ship",
]);

export function resolveSlackCheckout(
  project: EnrolledProject,
  queueRoot?: string,
): string | undefined {
  const local = verifyEnrolledCheckout(project, "localRoot");
  if (queueRoot === undefined) {
    return local ?? verifyEnrolledCheckout(project, "mirrorPath");
  }

  try {
    const checkout = fs.realpathSync(queueRoot);
    if (
      checkout === local ||
      checkout === verifyEnrolledCheckout(project, "mirrorPath")
    ) {
      return checkout;
    }
  } catch {
    return undefined;
  }
}

export async function handleSlashCommand(
  commandText: string,
  context: CommandContext,
): Promise<SlackBlockKit> {
  const { requestedProject, cleanedText } = parseProjectSelector(commandText);
  const [subcommand, ...args] = cleanedText.trim().split(/\s+/);

  // "help" returns the same rich help as no subcommand
  if (!subcommand || subcommand === "help") {
    return {
      response_type: "ephemeral",
      blocks: [
        {
          type: "header",
          text: {
            type: "plain_text",
            text: "🦩 gwrk — Slack Commands",
          },
        },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: [
              "*Clarity & Architecture*",
              "  `/gwrk research <initiative>` — scaffold & run first-principles research",
              "  `/gwrk adr [list|check|decide <ADR-NNN>|record <title>]` — manage architecture decisions",
              "  `/gwrk define <feature> [spec|plan|tasks|tests]` — define a feature artifact",
              "",
              "*Ship & Build*",
              "  `/gwrk ship <feature> <phase>` — ship a phase (branch → implement → review → PR)",
              "  `/gwrk dispatch <feature> <phase>` — enqueue a dispatch",
              "",
              "*Observe*",
              "  `/gwrk status [feature]` — system + feature status",
              "  `/gwrk plan [status|features|next|waves|critical|verify|sync]` — build plan status, initiatives, ready queue, waves, critical path, drift, and sync",
              "  `/gwrk pulse` — git velocity dashboard",
              "  `/gwrk effort <feature>` — effort estimation",
              "  `/gwrk logs [feature]` — latest run logs",
              "",
              "*Review*",
              "  `/gwrk approve <feature>` — approve a pending review",
              "  `/gwrk reject <feature>` — reject a pending review",
              "  `/gwrk pause` — pause the dispatch queue",
              "",
              "*Mentions*",
              "  `@gwrk <command>` — same commands, in-channel with threaded replies",
              "  `@gwrk what's the status?` — freeform → project summary",
              "  `/gwrk <command> --project <slug>` — select an enrolled project in shared channels or DMs",
            ].join("\n"),
          },
        },
      ],
    };
  }

  const handler = handlers[subcommand];
  if (!handler) {
    return {
      response_type: "ephemeral",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `:warning: Unknown command: \`${subcommand}\`\nRun \`/gwrk\` with no arguments to see all available commands.`,
          },
        },
      ],
    };
  }

  if (!context.routingService) {
    if (
      !context.workspaceId &&
      /^-?\d+$/.test(context.channelId) &&
      context.userId === `tg:${context.channelId}`
    ) {
      return handler(args, context);
    }
    return {
      response_type: "ephemeral",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: ":warning: Slack service is running without project routing configuration (REMOTE_AUTH_REQUIRED).",
          },
        },
      ],
    };
  }

  const isDirectMessage = Boolean(context.channelId?.startsWith("D"));
  const requiredAccess = requiredAccessForSlackCommand(subcommand, args[0]);
  const envelope = {
    workspaceId: context.workspaceId || "",
    channelId: context.channelId || "",
    isDirectMessage,
    actorUserId: context.userId,
    threadTs: context.threadTs,
    messageTs: context.messageTs,
    requestedProject,
    requiredAccess,
  };

  const decision = context.routingService.authorizeCommand(envelope);
  if (!decision.ok) {
    let text = `:warning: ${decision.message}`;
    if (decision.candidateSlugs && decision.candidateSlugs.length > 0) {
      text += ` Candidate projects: ${decision.candidateSlugs.join(", ")}`;
    }
    return {
      response_type: "ephemeral",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text,
          },
        },
      ],
    };
  }

  const hasMultiProjectQueue = supportsMultiProjectDispatch(context.queue);
  const isStartupQueueProject =
    context.queueProjectId === decision.project.projectId;
  const queueUnavailable =
    queueCommands.has(subcommand) &&
    !isStartupQueueProject &&
    !hasMultiProjectQueue;
  let threadTs = queueUnavailable
    ? undefined
    : (decision.recipient.threadTs ?? context.threadTs);
  const needsCheckout = !queueUnavailable && checkoutCommands.has(subcommand);
  const needsFeatureThread =
    !threadTs &&
    args[0] &&
    (queueUnavailable
      ? subcommand === "dispatch" || subcommand === "ship"
      : featureCommands.has(subcommand));
  const checkout =
    needsCheckout ||
    needsFeatureThread ||
    subcommand === "status" ||
    subcommand === "plan"
      ? resolveSlackCheckout(
          decision.project,
          (subcommand === "dispatch" || subcommand === "ship") &&
            !queueUnavailable &&
            !hasMultiProjectQueue &&
            isStartupQueueProject
            ? context.projectRoot
            : undefined,
        )
      : undefined;

  const threadCheckout = needsFeatureThread
    ? (checkout ?? resolveSlackCheckout(decision.project))
    : undefined;
  if (threadCheckout && needsFeatureThread) {
    const featureId = resolveScopedSlackFeature(
      threadCheckout,
      args[0],
    )?.featureId;
    if (featureId) {
      const storedThread = context.routingService.getFeatureThread(
        decision.project.projectId,
        featureId,
      );
      if (
        storedThread?.projectId === decision.project.projectId &&
        storedThread.workspaceId === decision.recipient.workspaceId &&
        storedThread.channelId === decision.recipient.channelId
      ) {
        threadTs = storedThread.rootTs;
      }
    }
  }

  if (queueUnavailable) {
    return {
      response_type: "ephemeral",
      ...(threadTs ? { thread_ts: threadTs } : {}),
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: ":warning: The dispatch queue is unavailable for this project.",
          },
        },
      ],
    };
  }

  if (needsCheckout && !checkout) {
    return {
      response_type: "ephemeral",
      thread_ts: threadTs,
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: ":warning: The project checkout is unavailable.",
          },
        },
      ],
    };
  }

  const projectContext: CommandContext = {
    ...context,
    projectRoot: checkout ?? context.projectRoot,
    verifiedCheckoutRoot: checkout,
    projectId: decision.project.projectId,
    projectSlug: decision.project.slug,
    enrolledProject: decision.project,
    projectRepository: decision.project.repoSlug
      ? (() => {
          const slug = normalizeGitRemoteSlug(decision.project.repoSlug);
          return slug?.split("/").length === 2
            ? `github.com/${slug}`
            : (slug ?? undefined);
        })()
      : undefined,
    recipient: {
      ...decision.recipient,
      ...(threadTs ? { threadTs } : {}),
    },
    threadTs,
  };

  const result = await handler(args, projectContext);
  if (threadTs?.trim() && !result.thread_ts) {
    result.thread_ts = threadTs;
  }
  return result;
}
