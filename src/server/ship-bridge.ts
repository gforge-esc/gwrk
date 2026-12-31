/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { warnCli } from "../adapters/cli/output-scope.js";
import {
  RemoteClientError,
  type RemoteServerClient,
} from "../adapters/http/remote-client.js";
import { redactAuthText } from "../domain/auth-policy.js";
import type { PostRunRequest } from "../domain/plan-api.js";
import type { NotifyRedactionInput } from "../domain/slack-delivery.js";
import type { ShipOrchestrator } from "../engine/ship-orchestrator.js";
import { detectDefaultBranch, getCurrentBranch } from "../utils/git.js";
import { resolveProjectId } from "../utils/project-id.js";
import { MessageBuilder } from "./slack-messages.js";
import { notifySlack } from "./slack-notify.js";
import type { DispatchRecord } from "./types.js";

export interface ShipBridgeOptions {
  readonly remoteClient?: Pick<RemoteServerClient, "reportRun" | "notify">;
  readonly projectId?: string;
  readonly deviceId?: string;
  readonly hostname?: string;
}

/**
 * ShipBridge connects ShipOrchestrator events to Slack notifications or a
 * remote hosted gwrk server via RemoteServerClient.
 * This allows the orchestrator to remain agnostic of the notification
 * system while still providing rich updates to Slack.
 */
export class ShipBridge {
  private record: DispatchRecord;
  private readonly remoteClient?: Pick<
    RemoteServerClient,
    "reportRun" | "notify"
  >;
  private readonly deviceId?: string;
  private readonly hostname?: string;
  private remoteRunId?: number;
  private startRunPromise?: Promise<void>;
  private readonly pending = new Set<Promise<void>>();

  constructor(
    orchestrator: ShipOrchestrator,
    cwd: string,
    options?: ShipBridgeOptions,
  ) {
    const startedAt = new Date().toISOString();
    this.remoteClient = options?.remoteClient;
    this.deviceId = options?.deviceId;
    this.hostname = options?.hostname;

    // Initialize with partial data, will be fully populated on ship:start
    this.record = {
      id: "pending",
      projectId: options?.projectId ?? resolveProjectId(cwd),
      featureId: "unknown",
      phaseId: "unknown",
      backend: "agy",
      status: "running",
      branchName: getCurrentBranch(cwd),
      projectRoot: cwd,
      trunkBranch: detectDefaultBranch(cwd, "develop"),
      attempts: [],
      tasks: [],
      createdAt: startedAt,
    };

    orchestrator.on("ship:start", (event) => {
      this.record.id = event.runId;
      this.record.featureId = event.featureId;
      this.record.phaseId = event.phaseId;
      this.record.backend = event.backend;
      this.record.attempts = [
        {
          attemptNumber: 1,
          backend: event.backend,
          startedAt: new Date().toISOString(),
        },
      ];

      if (this.remoteClient) {
        const body: PostRunRequest = {
          ...(this.record.projectId
            ? { projectId: this.record.projectId }
            : {}),
          featureId: event.featureId,
          phaseId: event.phaseId,
          command: "ship",
          agentBackend: event.backend,
          startedAt: this.record.createdAt,
          status: "running",
          ...(this.deviceId ? { deviceId: this.deviceId } : {}),
          ...(this.hostname ? { hostname: this.hostname } : {}),
        };
        const client = this.remoteClient;
        const promise = this.trackRemote(async () => {
          try {
            const response = await client.reportRun(body);
            if (typeof response?.runId === "number") {
              this.remoteRunId = response.runId;
            }
          } catch (error: unknown) {
            this.warnRemoteFailure("run start report", error);
          }
        });
        this.startRunPromise = promise;
        return;
      }

      // Foxtrot Charlie: No phaseStart notification.
      // The PE started the ship — they know. Only messages
      // with a bless CTA should reach Slack.
    });

    orchestrator.on("ship:failed", (event) => {
      this.record.status = "failed";

      if (this.remoteClient) {
        const client = this.remoteClient;
        const finishedAt = new Date().toISOString();
        this.trackRemote(async () => {
          await this.awaitStartRun();
          const runBody: PostRunRequest = {
            ...(this.record.projectId
              ? { projectId: this.record.projectId }
              : {}),
            ...(this.remoteRunId !== undefined
              ? { runId: this.remoteRunId }
              : {}),
            featureId: event.featureId,
            phaseId: event.phaseId,
            command: "ship",
            ...(this.record.backend
              ? { agentBackend: this.record.backend }
              : {}),
            finishedAt,
            exitCode: 1,
            status: "failed",
            ...(this.deviceId ? { deviceId: this.deviceId } : {}),
            ...(this.hostname ? { hostname: this.hostname } : {}),
          };
          const notifyBody: NotifyRedactionInput = {
            type: "phase_fail",
            ...(this.record.projectId
              ? { projectId: this.record.projectId }
              : {}),
            feature: event.featureId,
            phase: event.phaseId,
            ...(this.record.backend ? { backend: this.record.backend } : {}),
            ...(this.record.branchName
              ? { branch: this.record.branchName }
              : {}),
            ...(event.error ? { error: event.error } : {}),
          };
          await this.safeRemoteReport(client, runBody);
          await this.safeRemoteNotify(client, notifyBody);
        });
        return;
      }

      notifySlack(
        MessageBuilder.phaseFail(this.record, event.error),
        {
          type: "phase_fail",
          ...(this.record.projectId
            ? { projectId: this.record.projectId }
            : {}),
          feature: event.featureId,
          phase: event.phaseId,
          // biome-ignore lint/suspicious/noExplicitAny: notification payload envelope
          payload: { ...this.record, error: event.error } as any,
          timestamp: new Date().toISOString(),
        },
        {
          ...(this.record.projectId
            ? { projectId: this.record.projectId }
            : {}),
          projectRoot: this.record.projectRoot,
        },
      );
    });

    orchestrator.on("ship:complete", (event) => {
      const result = orchestrator.getResult?.();
      this.record.status = "completed";
      this.record.completedAt = new Date().toISOString();
      this.record.prNumber = result?.prNumber;
      this.record.prUrl = result?.prUrl;

      if (this.remoteClient) {
        const client = this.remoteClient;
        const finishedAt = this.record.completedAt;
        const durationS =
          typeof event.duration_ms === "number" &&
          Number.isFinite(event.duration_ms) &&
          event.duration_ms >= 0
            ? event.duration_ms / 1000
            : undefined;
        this.trackRemote(async () => {
          await this.awaitStartRun();
          const validPrNumber =
            typeof result?.prNumber === "number" &&
            Number.isInteger(result.prNumber) &&
            result.prNumber > 0
              ? result.prNumber
              : undefined;
          const validPrUrl =
            typeof result?.prUrl === "string" && result.prUrl.length > 0
              ? result.prUrl
              : undefined;
          const validTokensIn =
            typeof result?.usage?.inputTokens === "number" &&
            Number.isInteger(result.usage.inputTokens) &&
            result.usage.inputTokens >= 0
              ? result.usage.inputTokens
              : undefined;
          const validTokensOut =
            typeof result?.usage?.outputTokens === "number" &&
            Number.isInteger(result.usage.outputTokens) &&
            result.usage.outputTokens >= 0
              ? result.usage.outputTokens
              : undefined;
          const validCostUsd =
            typeof result?.usage?.costUsd === "number" &&
            Number.isFinite(result.usage.costUsd) &&
            result.usage.costUsd >= 0
              ? result.usage.costUsd
              : undefined;

          const runBody: PostRunRequest = {
            ...(this.record.projectId
              ? { projectId: this.record.projectId }
              : {}),
            ...(this.remoteRunId !== undefined
              ? { runId: this.remoteRunId }
              : {}),
            featureId: event.featureId,
            phaseId: event.phaseId,
            command: "ship",
            ...(this.record.backend
              ? { agentBackend: this.record.backend }
              : {}),
            finishedAt,
            exitCode: 0,
            status: "completed",
            ...(durationS !== undefined ? { durationS } : {}),
            ...(validPrNumber !== undefined ? { prNumber: validPrNumber } : {}),
            ...(validPrUrl !== undefined ? { prUrl: validPrUrl } : {}),
            ...(result?.gateResult !== undefined
              ? { gateResult: result.gateResult }
              : {}),
            ...(result?.reviewVerdict !== undefined
              ? { reviewVerdict: result.reviewVerdict }
              : {}),
            ...(validTokensIn !== undefined ? { tokensIn: validTokensIn } : {}),
            ...(validTokensOut !== undefined
              ? { tokensOut: validTokensOut }
              : {}),
            ...(validCostUsd !== undefined ? { costUsd: validCostUsd } : {}),
            ...(this.deviceId ? { deviceId: this.deviceId } : {}),
            ...(this.hostname ? { hostname: this.hostname } : {}),
          };
          const notifyBody: NotifyRedactionInput = {
            type: "review_ready",
            ...(this.record.projectId
              ? { projectId: this.record.projectId }
              : {}),
            feature: event.featureId,
            phase: event.phaseId,
            ...(this.record.backend ? { backend: this.record.backend } : {}),
            ...(this.record.branchName
              ? { branch: this.record.branchName }
              : {}),
            ...(validPrNumber !== undefined ? { prNumber: validPrNumber } : {}),
            ...(validPrUrl !== undefined ? { prUrl: validPrUrl } : {}),
          };
          await this.safeRemoteReport(client, runBody);
          await this.safeRemoteNotify(client, notifyBody);
        });
        return;
      }

      // Notify that it's ready for review (with blessing actions)
      // The phase_complete message is redundant if review_ready is sent
      notifySlack(
        MessageBuilder.reviewReady(this.record),
        {
          type: "review_ready",
          ...(this.record.projectId
            ? { projectId: this.record.projectId }
            : {}),
          feature: event.featureId,
          phase: event.phaseId,
          // biome-ignore lint/suspicious/noExplicitAny: notification payload envelope
          payload: this.record as any,
          timestamp: new Date().toISOString(),
        },
        {
          ...(this.record.projectId
            ? { projectId: this.record.projectId }
            : {}),
          projectRoot: this.record.projectRoot,
        },
      );
    });

    orchestrator.on("ship:blocked", (event) => {
      this.record.status = "failed"; // Blocked is a terminal failure state

      if (this.remoteClient) {
        const client = this.remoteClient;
        const finishedAt = new Date().toISOString();
        this.trackRemote(async () => {
          await this.awaitStartRun();
          const runBody: PostRunRequest = {
            ...(this.record.projectId
              ? { projectId: this.record.projectId }
              : {}),
            ...(this.remoteRunId !== undefined
              ? { runId: this.remoteRunId }
              : {}),
            featureId: event.featureId,
            phaseId: event.phaseId,
            command: "ship",
            ...(this.record.backend
              ? { agentBackend: this.record.backend }
              : {}),
            finishedAt,
            exitCode: 1,
            status: "failed",
            ...(this.deviceId ? { deviceId: this.deviceId } : {}),
            ...(this.hostname ? { hostname: this.hostname } : {}),
          };
          const notifyBody: NotifyRedactionInput = {
            type: "phase_fail",
            ...(this.record.projectId
              ? { projectId: this.record.projectId }
              : {}),
            feature: event.featureId,
            phase: event.phaseId,
            ...(this.record.backend ? { backend: this.record.backend } : {}),
            ...(this.record.branchName
              ? { branch: this.record.branchName }
              : {}),
            error: `BLOCKED: ${event.reason}. Escalate to Principal Engineer.`,
          };
          await this.safeRemoteReport(client, runBody);
          await this.safeRemoteNotify(client, notifyBody);
        });
        return;
      }

      notifySlack(
        MessageBuilder.phaseFail(
          this.record,
          `BLOCKED: ${event.reason}. Escalate to Principal Engineer.`,
        ),
        {
          type: "phase_fail",
          ...(this.record.projectId
            ? { projectId: this.record.projectId }
            : {}),
          feature: event.featureId,
          phase: event.phaseId,
          // biome-ignore lint/suspicious/noExplicitAny: notification payload envelope
          payload: { ...this.record, error: event.reason } as any,
          timestamp: new Date().toISOString(),
        },
        {
          ...(this.record.projectId
            ? { projectId: this.record.projectId }
            : {}),
          projectRoot: this.record.projectRoot,
        },
      );
    });

    orchestrator.on("define:spec:ready", (event) => {
      if (this.remoteClient) {
        const client = this.remoteClient;
        const notifyBody: NotifyRedactionInput = {
          type: "define_spec_ready",
          ...(this.record.projectId
            ? { projectId: this.record.projectId }
            : {}),
          feature: event.featureId,
          specPath: event.specPath,
        };
        this.trackRemote(async () => {
          await this.safeRemoteNotify(client, notifyBody);
        });
        return;
      }

      notifySlack(
        MessageBuilder.specReady(event.featureId, event.specPath),
        {
          type: "spec_ready",
          ...(this.record.projectId
            ? { projectId: this.record.projectId }
            : {}),
          feature: event.featureId,
          // biome-ignore lint/suspicious/noExplicitAny: notification payload envelope
          payload: event as any,
          timestamp: new Date().toISOString(),
        },
        {
          ...(this.record.projectId
            ? { projectId: this.record.projectId }
            : {}),
          projectRoot: this.record.projectRoot,
        },
      );
    });

    orchestrator.on("define:plan:ready", (event) => {
      if (this.remoteClient) {
        const client = this.remoteClient;
        const notifyBody: NotifyRedactionInput = {
          type: "define_plan_ready",
          ...(this.record.projectId
            ? { projectId: this.record.projectId }
            : {}),
          feature: event.featureId,
          planPath: event.planPath,
          phaseCount: event.phaseCount,
        };
        this.trackRemote(async () => {
          await this.safeRemoteNotify(client, notifyBody);
        });
        return;
      }

      notifySlack(
        MessageBuilder.planReady(
          event.featureId,
          event.planPath,
          event.phaseCount,
        ),
        {
          type: "plan_ready",
          ...(this.record.projectId
            ? { projectId: this.record.projectId }
            : {}),
          feature: event.featureId,
          // biome-ignore lint/suspicious/noExplicitAny: notification payload envelope
          payload: event as any,
          timestamp: new Date().toISOString(),
        },
        {
          ...(this.record.projectId
            ? { projectId: this.record.projectId }
            : {}),
          projectRoot: this.record.projectRoot,
        },
      );
    });
  }

  public getRemoteRunId(): number | undefined {
    return this.remoteRunId;
  }

  public async flush(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }

  private trackRemote(task: () => Promise<void>): Promise<void> {
    const promise = task().finally(() => {
      this.pending.delete(promise);
    });
    this.pending.add(promise);
    return promise;
  }

  private async awaitStartRun(): Promise<void> {
    if (this.startRunPromise) {
      await this.startRunPromise;
    }
  }

  private async safeRemoteReport(
    client: Pick<RemoteServerClient, "reportRun" | "notify">,
    body: PostRunRequest,
  ): Promise<void> {
    try {
      const response = await client.reportRun(body);
      if (
        this.remoteRunId === undefined &&
        typeof response?.runId === "number"
      ) {
        this.remoteRunId = response.runId;
      }
    } catch (error: unknown) {
      this.warnRemoteFailure("run report", error);
    }
  }

  private async safeRemoteNotify(
    client: Pick<RemoteServerClient, "reportRun" | "notify">,
    body: NotifyRedactionInput,
  ): Promise<void> {
    try {
      await client.notify(body);
    } catch (error: unknown) {
      this.warnRemoteFailure("notification", error);
    }
  }

  private warnRemoteFailure(action: string, error: unknown): void {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const statusCode =
      error instanceof RemoteClientError ? error.statusCode : undefined;
    const isAuthError =
      statusCode === 401 ||
      statusCode === 403 ||
      /\b(?:401|403)\b/.test(rawMessage);
    const hint = isAuthError
      ? " Verify --credential-file, --credential-origin, and project role grants."
      : "";
    warnCli(
      redactAuthText(`Warning: remote ${action} failed: ${rawMessage}${hint}`),
    );
  }
}
