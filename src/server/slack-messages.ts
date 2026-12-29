/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { ContextBlock, KnownBlock } from "@slack/types";
import {
  type HarvestDeliveryReceipt,
  buildHarvestDeliveryReceipt,
} from "../domain/delivery-check.js";
import {
  type FeatureImplementationReport,
  formatFeatureReportSlackSummary,
} from "../domain/feature-report.js";
import type {
  CompressionReport,
  PulseReport,
  PulseSnapshot,
} from "../engine/types.js";
import type { DispatchRecord } from "./types.js";

export interface SlackMessage {
  channel?: string;
  thread_ts?: string;
  metadata?: {
    event_type: "gwrk_notification";
    event_payload: { projectId: string; clientMetadataKey: string };
  };
  blocks: KnownBlock[];
  text: string;
}

const ANSI_CSI_REGEX = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`,
  "g",
);

function formatSlackErrorSnippet(
  error: string | undefined,
  maxChars = 2400,
): string {
  const cleaned = (error || "Unknown error")
    .replace(ANSI_CSI_REGEX, "")
    .replace(/```/g, "'''");
  if (cleaned.length <= maxChars) return cleaned;
  return `...(truncated)\n${cleaned.slice(-maxChars)}`;
}

function projectContext(project?: {
  projectId?: string;
  projectSlug?: string;
}): ContextBlock[] {
  const label = project?.projectSlug || project?.projectId;
  return label
    ? [
        {
          type: "context",
          elements: [{ type: "mrkdwn", text: `*Project:* \`${label}\`` }],
        },
      ]
    : [];
}

export const MessageBuilder = {
  phaseStart(dispatch: DispatchRecord): SlackMessage {
    const text = `🚀 Phase ${dispatch.phaseId} started for ${dispatch.featureId}`;
    return {
      text,
      blocks: [
        {
          type: "header",
          text: {
            type: "plain_text",
            text: `🚀 Phase Start: ${dispatch.featureId}`,
          },
        },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*Phase:* ${dispatch.phaseId}` },
            { type: "mrkdwn", text: `*Agent:* \`${dispatch.backend}\`` },
            { type: "mrkdwn", text: `*Branch:* \`${dispatch.branchName}\`` },
            { type: "mrkdwn", text: `*Status:* ${dispatch.status}` },
          ],
        },
        {
          type: "context",
          elements: [
            {
              type: "mrkdwn",
              text: `Created at ${new Date(dispatch.createdAt).toLocaleString()}`,
            },
          ],
        },
      ],
    };
  },

  phaseComplete(dispatch: DispatchRecord): SlackMessage {
    const text = `✅ Phase ${dispatch.phaseId} completed for ${dispatch.featureId}`;
    return {
      text,
      blocks: [
        {
          type: "header",
          text: {
            type: "plain_text",
            text: `✅ Phase Complete: ${dispatch.featureId}`,
          },
        },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*Phase:* ${dispatch.phaseId}` },
            { type: "mrkdwn", text: `*Agent:* \`${dispatch.backend}\`` },
            { type: "mrkdwn", text: `*Status:* ${dispatch.status}` },
          ],
        },
      ],
    };
  },

  reviewReady(
    dispatch: DispatchRecord & {
      report?: FeatureImplementationReport;
      projectId?: string;
      projectSlug?: string;
      rootTs?: string;
    },
  ): SlackMessage {
    const text = `🔍 Review ready for ${dispatch.featureId} (${dispatch.phaseId})`;
    const routing = {
      ...(dispatch.projectId ? { projectId: dispatch.projectId } : {}),
      ...(dispatch.projectSlug ? { projectSlug: dispatch.projectSlug } : {}),
      ...(dispatch.rootTs ? { rootTs: dispatch.rootTs } : {}),
    };
    const value = JSON.stringify({
      ...routing,
      featureId: dispatch.featureId,
      phaseId: dispatch.phaseId,
      prNumber: dispatch.prNumber,
    });

    const blocks: KnownBlock[] = [
      {
        type: "header",
        text: {
          type: "plain_text",
          text: `🔍 Review Ready: ${dispatch.featureId}`,
        },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: dispatch.report
            ? formatFeatureReportSlackSummary(dispatch.report)
            : `Phase *${dispatch.phaseId}* is ready for your review. All tests passed.`,
        },
      },
    ];

    blocks.push(...projectContext(dispatch));

    if (dispatch.prUrl) {
      const filesUrl = dispatch.prUrl.endsWith("/files")
        ? dispatch.prUrl
        : `${dispatch.prUrl}/files`;
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: dispatch.report
            ? `*Pull Request:* <${dispatch.prUrl}|#${dispatch.prNumber || "PR"}> · <${filesUrl}|Changed files>`
            : `*Pull Request:* <${dispatch.prUrl}|#${dispatch.prNumber || "PR"}>`,
        },
      });
    }

    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "✅ Merge" },
          style: "primary",
          action_id: "merge_pr",
          value,
        },
        {
          type: "button",
          text: { type: "plain_text", text: "🔄 Request Changes" },
          action_id: "request_changes",
          value,
        },
        {
          type: "button",
          text: { type: "plain_text", text: "🔍 View Review" },
          action_id: "view_review",
          value,
        },
      ],
    });

    return { text, blocks };
  },

  phaseFail(
    dispatch: DispatchRecord & {
      projectId?: string;
      projectSlug?: string;
      rootTs?: string;
    },
    error?: string,
  ): SlackMessage {
    const text = `❌ Phase ${dispatch.phaseId} failed for ${dispatch.featureId}`;
    const routing = {
      ...(dispatch.projectId ? { projectId: dispatch.projectId } : {}),
      ...(dispatch.projectSlug ? { projectSlug: dispatch.projectSlug } : {}),
      ...(dispatch.rootTs ? { rootTs: dispatch.rootTs } : {}),
    };
    const value = JSON.stringify({
      ...routing,
      featureId: dispatch.featureId,
      phaseId: dispatch.phaseId,
    });

    return {
      text,
      blocks: [
        {
          type: "header",
          text: {
            type: "plain_text",
            text: `❌ Phase Failure: ${dispatch.featureId}`,
          },
        },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*Phase:* ${dispatch.phaseId}` },
            { type: "mrkdwn", text: `*Agent:* \`${dispatch.backend}\`` },
          ],
        },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*Error:*\n\`\`\`${formatSlackErrorSnippet(error)}\`\`\``,
          },
        },
        ...projectContext(dispatch),
        {
          type: "actions",
          elements: [
            {
              type: "button",
              text: { type: "plain_text", text: "🔄 Retry" },
              style: "primary",
              action_id: "retry_phase",
              value,
            },
            {
              type: "button",
              text: { type: "plain_text", text: "📋 View Logs" },
              action_id: "view_logs",
              value,
            },
          ],
        },
      ],
    };
  },

  ciResult(
    dispatch: DispatchRecord,
    ci: { passed: boolean; summary: string },
  ): SlackMessage {
    const statusIcon = ci.passed ? "✅" : "❌";
    const text = `${statusIcon} CI Results for ${dispatch.featureId}`;

    const blocks: KnownBlock[] = [
      {
        type: "header",
        text: {
          type: "plain_text",
          text: `${statusIcon} CI Results: ${dispatch.featureId}`,
        },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: ci.summary,
        },
      },
    ];

    if (dispatch.prUrl) {
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Pull Request:* <${dispatch.prUrl}|#${dispatch.prNumber || "PR"}>`,
        },
      });
    }

    return { text, blocks };
  },

  pulseSummary(report: PulseReport): SlackMessage {
    const text = "📊 Pulse Daily Summary";
    const blocks: KnownBlock[] = [
      {
        type: "header",
        text: { type: "plain_text", text: "📊 Pulse Daily Summary" },
      },
    ];

    for (const repo of report.repositories) {
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*${repo.repoName}*\nLOC: ${repo.mainLoc} (+${repo.draftLoc} draft)\nTrend: ${repo.weeklyBuckets.length > 0 ? "Scanned" : "New"}`,
        },
      });
    }

    blocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `Generated at ${new Date(report.generatedAt).toLocaleString()}`,
        },
      ],
    });

    return { text, blocks };
  },

  doneDone(
    featureId: string,
    report?: CompressionReport,
    delivery?: HarvestDeliveryReceipt,
  ): SlackMessage {
    const receipt = delivery ?? buildHarvestDeliveryReceipt({ featureId });
    const text = `🚢 Shipped ${featureId} (delivery check pending)`;
    const blocks: KnownBlock[] = [
      {
        type: "header",
        text: {
          type: "plain_text",
          text: "🚢 Shipped — Delivery Check Pending",
          emoji: true,
        },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*${featureId}* has been shipped. Its pull request merged. Status: *${receipt.shippingStatus}* (delivery: *${receipt.deliveryStatus}*).`,
        },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Next delivery check:* ${receipt.nextCheckPrompt}${receipt.prUrl ? `\n<${receipt.prUrl}|View merged PR on GitHub>` : ""}`,
        },
      },
    ];

    if (report) {
      blocks.push({
        type: "section",
        fields: [
          {
            type: "mrkdwn",
            text: `*Point Compression:* ${report.compression.pointCompression.toFixed(1)}x`,
          },
          {
            type: "mrkdwn",
            text: `*Total Compression:* ${report.compression.totalCompression.toFixed(1)}x`,
          },
          {
            type: "mrkdwn",
            text: `*Coding Time:* ${(report.actuals.activeCodingMinutes / 60).toFixed(1)}h`,
          },
          {
            type: "mrkdwn",
            text: `*Delivery Window:* ${(report.actuals.deliveryWindowHours / 24).toFixed(1)}d`,
          },
        ],
      });

      if (report.actuals.dormancyDays > 0) {
        blocks.push({
          type: "context",
          elements: [
            {
              type: "mrkdwn",
              text: `💤 Dormancy: ${report.actuals.dormancyDays} days`,
            },
          ],
        });
      }
    }

    return { text, blocks };
  },

  batchedSummary(events: { type: string; feature: string }[]): SlackMessage {
    const text = "🔔 Batched Notification Summary";
    const eventList = events.map((e) => `• ${e.type}: ${e.feature}`).join("\n");
    return {
      text,
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: "🔔 Batched Summary" },
        },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `While you were away, the following events occurred:\n${eventList}`,
          },
        },
      ],
    };
  },

  specReady(
    featureId: string,
    specPath: string,
    routing?: {
      projectId?: string;
      projectSlug?: string;
      rootTs?: string;
      specUrl?: string;
    },
  ): SlackMessage {
    const text = `📄 Spec Ready for ${featureId}`;
    const value = JSON.stringify({
      ...(routing?.projectId ? { projectId: routing.projectId } : {}),
      ...(routing?.projectSlug ? { projectSlug: routing.projectSlug } : {}),
      featureId,
      specPath,
      ...(routing?.rootTs ? { rootTs: routing.rootTs } : {}),
    });

    const reviewTarget = routing?.specUrl
      ? `<${routing.specUrl}|Review spec on GitHub>`
      : "in the repository";

    return {
      text,
      blocks: [
        {
          type: "header",
          text: {
            type: "plain_text",
            text: `📄 Spec Ready: ${featureId}`,
          },
        },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `The specification for *${featureId}* is ready for your review ${reviewTarget}.`,
          },
        },
        ...projectContext(routing),
        {
          type: "actions",
          elements: [
            {
              type: "button",
              text: { type: "plain_text", text: "✅ Approve & Plan" },
              style: "primary",
              action_id: "approve_spec",
              value,
            },
            {
              type: "button",
              text: { type: "plain_text", text: "🔄 Revise Spec" },
              action_id: "revise_spec",
              value,
            },
          ],
        },
      ],
    };
  },

  planReady(
    featureId: string,
    planPath: string,
    phaseCount: number,
    routing?: {
      projectId?: string;
      projectSlug?: string;
      rootTs?: string;
      planUrl?: string;
    },
  ): SlackMessage {
    const text = `🗺️ Plan Ready for ${featureId} (${phaseCount} phases)`;
    const value = JSON.stringify({
      ...(routing?.projectId ? { projectId: routing.projectId } : {}),
      ...(routing?.projectSlug ? { projectSlug: routing.projectSlug } : {}),
      featureId,
      planPath,
      ...(routing?.rootTs ? { rootTs: routing.rootTs } : {}),
    });

    const reviewTarget = routing?.planUrl
      ? `<${routing.planUrl}|Review plan on GitHub>`
      : "in the repository";

    const blocks: KnownBlock[] = [
      {
        type: "header",
        text: {
          type: "plain_text",
          text: `🗺️ Plan Ready: ${featureId}`,
        },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `The build plan for *${featureId}* is ready with *${phaseCount}* phases. ${reviewTarget}.`,
        },
      },
      ...projectContext(routing),
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "✅ Approve & Implement" },
            style: "primary",
            action_id: "approve_plan",
            value,
          },
          {
            type: "button",
            text: { type: "plain_text", text: "🔄 Revise Plan" },
            action_id: "revise_plan",
            value,
          },
        ],
      },
    ];

    return { text, blocks };
  },
};
