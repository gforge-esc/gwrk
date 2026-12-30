/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveProjectId } from "../../adapters/git/index.js";
import { createGitHubHarvestAdapter } from "../../adapters/github/index.js";
import { createHarvestExecutionAdapter } from "../../adapters/harvest/index.js";
import {
  createSqliteOperationsStoreAdapter,
  createSqliteProjectRegistryAdapter,
} from "../../adapters/sqlite/index.js";
import { getGateResults } from "../../db/gates.js";
import { openDatabase } from "../../db/index.js";
import { listRuns } from "../../db/runs.js";
import type { EnrolledProject } from "../../domain/project-registry.js";
import { harvestFeature } from "../../engine/harvest.js";
import type { NotificationPort } from "../../ports/notification-port.js";
import type {
  GitHubHarvestPort,
  HarvestExecutionPort,
  HarvestPullRequestFact,
} from "../../ports/operations-port.js";
import type { VcsHarvestExtensions, VcsPort } from "../../ports/vcs-port.js";
import { createOutboxDeliveryService } from "../delivery/outbox.js";
import { createDurableHarvestService } from "./index.js";

let root: string;
let dbPath: string;
let db: ReturnType<typeof openDatabase>;
let time: string;
let alphaProject: EnrolledProject;
let betaProject: EnrolledProject;

const SECRET = "test-webhook-secret";
const MERGE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);
const MOVED_SHA = "c".repeat(40);

function createEnrolledRepo(
  baseDir: string,
  slug: string,
  repoSlug: string,
  workspaceId: string,
  channelId: string,
): EnrolledProject {
  const repoDir = join(baseDir, slug);
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync(
    "git",
    ["remote", "add", "origin", `https://github.com/${repoSlug}.git`],
    { cwd: repoDir },
  );
  const projectId = resolveProjectId(repoDir);
  return {
    projectId,
    slug,
    name: slug.toUpperCase(),
    repoSlug,
    trunkBranch: "main",
    localRoot: repoDir,
    mirrorPath: null,
    runnerPolicy: { allowedKinds: ["local"] },
    slack: { workspaceId, channelId, sharedChannel: false },
    legacyProjectIds: [],
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
  };
}

function advanceSeconds(seconds: number): void {
  time = new Date(Date.parse(time) + seconds * 1000).toISOString();
}

function signWebhook(payload: unknown, secret = SECRET) {
  const rawBody = Buffer.from(JSON.stringify(payload), "utf8");
  const signatureHeader = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  return { rawBody, signatureHeader, parsedPayload: payload };
}

function prWebhookPayload(overrides?: {
  repoSlug?: string;
  headRepoSlug?: string | null;
  prNumber?: number;
  merged?: boolean;
  baseBranch?: string;
  headBranch?: string;
  headSha?: string;
  mergeCommitSha?: string | null;
  mergedAt?: string | null;
  closedAt?: string;
}) {
  const repoSlug = overrides?.repoSlug ?? "acme/alpha";
  const headRepoSlug =
    overrides?.headRepoSlug === undefined ? repoSlug : overrides.headRepoSlug;
  const prNumber = overrides?.prNumber ?? 42;
  const merged = overrides?.merged ?? true;
  return {
    action: "closed",
    repository: { full_name: repoSlug },
    pull_request: {
      number: prNumber,
      html_url: `https://github.com/${repoSlug}/pull/${prNumber}`,
      state: "closed",
      merged,
      merge_commit_sha:
        overrides?.mergeCommitSha !== undefined
          ? overrides.mergeCommitSha
          : merged
            ? MERGE_SHA
            : null,
      merged_at:
        overrides?.mergedAt !== undefined
          ? overrides.mergedAt
          : merged
            ? "2026-11-18T00:01:00.000Z"
            : null,
      closed_at: overrides?.closedAt ?? "2026-11-18T00:01:00.000Z",
      base: {
        ref: overrides?.baseBranch ?? "main",
        repo: { full_name: repoSlug },
      },
      head: {
        ref: overrides?.headBranch ?? "feat/049-durable-phase-01",
        sha: overrides?.headSha ?? HEAD_SHA,
        repo: headRepoSlug ? { full_name: headRepoSlug } : null,
      },
    },
  };
}

function prFact(
  overrides?: Partial<HarvestPullRequestFact>,
): HarvestPullRequestFact {
  const repoSlug = overrides?.repoSlug ?? "acme/alpha";
  const prNumber = overrides?.prNumber ?? 42;
  const merged = overrides?.merged ?? true;
  return {
    repoSlug,
    headRepoSlug:
      overrides?.headRepoSlug !== undefined ? overrides.headRepoSlug : repoSlug,
    prNumber,
    prUrl:
      overrides?.prUrl ?? `https://github.com/${repoSlug}/pull/${prNumber}`,
    state: overrides?.state ?? (merged ? "MERGED" : "CLOSED"),
    merged,
    baseBranch: overrides?.baseBranch ?? "main",
    headBranch: overrides?.headBranch ?? "feat/049-durable-phase-01",
    headSha: overrides?.headSha !== undefined ? overrides.headSha : HEAD_SHA,
    mergeCommitSha:
      overrides?.mergeCommitSha !== undefined
        ? overrides.mergeCommitSha
        : merged
          ? MERGE_SHA
          : null,
    mergedAt:
      overrides?.mergedAt !== undefined
        ? overrides.mergedAt
        : merged
          ? "2026-11-18T00:01:00.000Z"
          : null,
    closedAt: overrides?.closedAt ?? "2026-11-18T00:01:00.000Z",
  };
}

function createHarness(options?: { leaseDurationMs?: number }) {
  let idSeq = 0;
  const realGithubVerifier = createGitHubHarvestAdapter();

  const vcs: VcsHarvestExtensions & Pick<VcsPort, "discoverIdentityFacts"> = {
    fetchBranch: vi.fn().mockResolvedValue(undefined),
    resolveRefSha: vi.fn().mockResolvedValue(MERGE_SHA),
    isCommitAncestorOfRef: vi.fn().mockResolvedValue(true),
    createDetachedCheckout: vi.fn().mockImplementation(async (cwd, sha) => ({
      checkoutDir: `${cwd}/.detached-${sha.slice(0, 8)}`,
      commitSha: sha,
    })),
    removeDetachedCheckout: vi.fn().mockResolvedValue(undefined),
    getRemoteBranchSha: vi.fn().mockResolvedValue(HEAD_SHA),
    deleteRemoteBranchAtTip: vi.fn().mockResolvedValue({ deleted: true }),
    discoverIdentityFacts: vi.fn().mockImplementation((cwd: string) => ({
      projectRoot: cwd,
      remoteOriginUrl:
        cwd === betaProject.localRoot
          ? "https://github.com/acme/beta.git"
          : "https://github.com/acme/alpha.git",
      gitCommonDir: `${cwd}/.git`,
    })),
  };

  const github: GitHubHarvestPort = {
    verifyWebhookSignature: (rawBody, sig, secret) =>
      realGithubVerifier.verifyWebhookSignature(rawBody, sig, secret),
    listTerminalPullRequests: vi.fn().mockResolvedValue([]),
    getPullRequest: vi.fn().mockResolvedValue(prFact()),
  };

  const executor: HarvestExecutionPort = {
    discoverPhasesAtCheckout: vi.fn().mockResolvedValue(["phase-01"]),
    verifyGatesAtCheckout: vi.fn().mockResolvedValue({
      passed: 2,
      failed: 0,
      total: 2,
      failedTaskIds: [],
    }),
    recordLearningAtCheckout: vi.fn().mockResolvedValue({
      linkedRunId: null,
      forecastMissing: false,
      pointCompression: 3.2,
      summaryText: "Done Done! 049-durable phase-01 shipped.",
      blocks: [{ type: "section", text: { type: "mrkdwn", text: "Shipped" } }],
    }),
  };

  const notify = vi
    .fn<NotificationPort["notify"]>()
    .mockImplementation(async (payload) => ({
      delivered: true,
      channelId: payload.channel ?? payload.recipient?.channelId ?? "C1",
      messageTs: "1700000001.000100",
      threadTs: payload.threadTs ?? payload.recipient?.threadTs,
    }));

  const reconcileDelivery = vi
    .fn<NonNullable<NotificationPort["reconcileDelivery"]>>()
    .mockResolvedValue({
      status: "indeterminate",
      reason: "lookup_unavailable",
    });

  const build = () => {
    const store = createSqliteOperationsStoreAdapter({ db });
    const registry = createSqliteProjectRegistryAdapter({ db });
    const clock = { nowIso: () => time, nowMs: () => Date.parse(time) };
    const newId = () => `harv-${++idSeq}`;
    const outbox = createOutboxDeliveryService({
      store,
      registry,
      notifier: { notify, reconcileDelivery },
      clock,
      newId,
    });
    const service = createDurableHarvestService({
      store,
      registry,
      vcs,
      github,
      executor,
      outbox,
      clock,
      newId,
      leaseDurationMs: options?.leaseDurationMs ?? 60_000,
    });
    return { service, store, registry, outbox };
  };

  const reopen = () => {
    db.close();
    db = openDatabase({ dbPath });
    return build();
  };

  return {
    ...build(),
    reopen,
    vcs,
    github,
    executor,
    notify,
    reconcileDelivery,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gwrk-harvest-service-"));
  dbPath = join(root, "ledger.sqlite");
  db = openDatabase({ dbPath });
  time = "2026-11-18T00:00:00.000Z";
  alphaProject = createEnrolledRepo(root, "alpha", "acme/alpha", "W1", "C1");
  betaProject = createEnrolledRepo(root, "beta", "acme/beta", "W2", "C2");
  const registry = createSqliteProjectRegistryAdapter({ db });
  registry.enrollProject(alphaProject);
  registry.enrollProject(betaProject);
  registry.bindFeatureThread({
    projectId: alphaProject.projectId,
    featureId: "049-durable",
    workspaceId: "W1",
    channelId: "C1",
    rootTs: "1700000000.000000",
    updatedAt: time,
  });
});

afterEach(() => {
  if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("DurableHarvestService", () => {
  it.each([
    { label: "absent", secret: undefined },
    { label: "empty", secret: "" },
    { label: "whitespace", secret: "   " },
  ])(
    "TR-002 security regression: rejects $label webhook secrets before durable writes",
    async ({ label, secret }) => {
      const harness = createHarness();
      const result = await harness.service.ingestWebhook({
        deliveryId: `security-secret-${label}`,
        eventType: "pull_request",
        ...signWebhook(prWebhookPayload(), secret ?? "synthetic-unused-secret"),
        webhookSecret: secret,
      });
      const operationCount = db
        .prepare("SELECT COUNT(*) AS count FROM harvest_operations")
        .get() as { count: number };
      const deliveryCount = db
        .prepare("SELECT COUNT(*) AS count FROM harvest_deliveries")
        .get() as { count: number };
      expect.soft(result.accepted).toBe(false);
      expect.soft(operationCount.count).toBe(0);
      expect.soft(deliveryCount.count).toBe(0);
      expect(harness.vcs.fetchBranch).not.toHaveBeenCalled();
      expect(harness.executor.verifyGatesAtCheckout).not.toHaveBeenCalled();
      expect(harness.notify).not.toHaveBeenCalled();
    },
  );

  it("TR-002 converges duplicate webhook, poller and manual deliveries onto one merge and rejects stale close", async () => {
    const harness = createHarness();

    // Invalid signature is rejected before writing anything.
    const bad = await harness.service.ingestWebhook({
      deliveryId: "del-bad",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload(), "wrong-secret"),
      webhookSecret: SECRET,
    });
    expect(bad).toEqual({
      accepted: false,
      httpStatus: 401,
      reason: expect.any(String),
    });

    // 1. Signed webhook commits durable intake without executing gates on the HTTP path.
    const signed = signWebhook(prWebhookPayload());
    const firstWebhook = await harness.service.ingestWebhook({
      deliveryId: "del-1",
      eventType: "pull_request",
      ...signed,
      webhookSecret: SECRET,
    });
    expect(firstWebhook.accepted).toBe(true);
    if (!firstWebhook.accepted) return;
    expect(firstWebhook.summary.status).toBe("accepted");
    expect(firstWebhook.summary.deduplicatedTransport).toBe(false);
    expect(harness.executor.verifyGatesAtCheckout).not.toHaveBeenCalled();

    // 2. Duplicate transport delivery returns same operationId.
    const replayWebhook = await harness.service.ingestWebhook({
      deliveryId: "del-1",
      eventType: "pull_request",
      ...signed,
      webhookSecret: SECRET,
    });
    expect(replayWebhook.accepted).toBe(true);
    if (!replayWebhook.accepted) return;
    expect(replayWebhook.summary.operationId).toBe(
      firstWebhook.summary.operationId,
    );
    expect(replayWebhook.summary.deduplicatedTransport).toBe(true);

    // 3. Resume executes all 5 stages once.
    const resumed = await harness.service.resumeIncomplete("runner-1");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({
      operationId: firstWebhook.summary.operationId,
      status: "completed",
      pendingStages: [],
      failedStages: [],
    });
    expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.vcs.deleteRemoteBranchAtTip).toHaveBeenCalledTimes(1);
    expect(harness.vcs.removeDetachedCheckout).toHaveBeenCalledTimes(1);

    // 4. Poller seeing the same merged PR converges on the completed operation without re-running stages.
    vi.mocked(harness.github.listTerminalPullRequests).mockResolvedValueOnce([
      prFact(),
    ]);
    const polled = await harness.service.pollProject(alphaProject, "poller-1");
    expect(polled).toHaveLength(1);
    expect(polled[0].operationId).toBe(firstWebhook.summary.operationId);
    expect(polled[0].deduplicatedWork).toBe(true);
    expect(polled[0].status).toBe("completed");
    expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(1);
    expect(
      harness.store.getHarvestCursor(alphaProject.projectId),
    ).toMatchObject({
      lastTerminalAt: "2026-11-18T00:01:00.000Z",
      lastPrNumber: 42,
      lastError: null,
    });

    // 5. Manual CLI harvest for PR #42 converges on the same operation.
    const manual = await harness.service.runManualHarvest({
      project: alphaProject,
      featureId: "049-durable",
      phaseId: "phase-01",
      prNumber: 42,
      updateLocalTaskState: false,
      ownerId: "cli-1",
    });
    expect(manual).toHaveLength(1);
    expect(manual[0].operationId).toBe(firstWebhook.summary.operationId);
    expect(manual[0].status).toBe("completed");
    expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(1);

    // 6. Out-of-order stale closed_unmerged webhook cannot overwrite verified merge.
    const staleClose = await harness.service.ingestWebhook({
      deliveryId: "del-stale-close",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload({ merged: false, mergeCommitSha: null })),
      webhookSecret: SECRET,
    });
    expect(staleClose.accepted).toBe(true);
    if (!staleClose.accepted) return;
    expect(staleClose.summary.operationId).toBe(
      firstWebhook.summary.operationId,
    );
    expect(staleClose.summary.status).toBe("completed");
    expect(
      harness.store.getOperationsStatus(alphaProject.projectId).harvest
        .closedUnmergedCount,
    ).toBe(0);
  });

  it("TR-002 isolates two enrolled repositories sharing the same feature, PR number and merge SHA", async () => {
    const harness = createHarness();
    const alphaIn = await harness.service.ingestWebhook({
      deliveryId: "del-alpha-42",
      eventType: "pull_request",
      ...signWebhook(
        prWebhookPayload({ repoSlug: "acme/alpha", prNumber: 42 }),
      ),
      webhookSecret: SECRET,
    });
    const betaIn = await harness.service.ingestWebhook({
      deliveryId: "del-beta-42",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload({ repoSlug: "acme/beta", prNumber: 42 })),
      webhookSecret: SECRET,
    });
    expect(alphaIn.accepted && betaIn.accepted).toBe(true);
    if (!alphaIn.accepted || !betaIn.accepted) return;
    expect(alphaIn.summary.operationId).not.toBe(betaIn.summary.operationId);

    const summaries = await harness.service.resumeIncomplete("runner-1");
    expect(summaries).toHaveLength(2);
    expect(summaries.every((s) => s.status === "completed")).toBe(true);
    expect(harness.notify).toHaveBeenCalledTimes(2);
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: alphaProject.projectId,
        channel: "C1",
      }),
    );
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: betaProject.projectId,
        channel: "C2",
      }),
    );
  });

  it("TR-003 resumes cleanly after injected faults at git_sync, gate_verify, learning_record, slack_delivery and branch_cleanup", async () => {
    const harness = createHarness();
    const accepted = await harness.service.ingestWebhook({
      deliveryId: "del-faults",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload()),
      webhookSecret: SECRET,
    });
    expect(accepted.accepted).toBe(true);

    // Fault 1: git_sync fetch fails.
    vi.mocked(harness.vcs.fetchBranch).mockRejectedValueOnce(
      new Error("network unreachable"),
    );
    const attempt1 = await harness.service.resumeIncomplete("runner-1");
    expect(attempt1[0].status).toBe("running");
    expect(attempt1[0].pendingStages).toContain("git_sync");
    expect(harness.executor.verifyGatesAtCheckout).not.toHaveBeenCalled();

    // Fault 2: lease expires, git_sync succeeds, gate_verify throws transient error.
    advanceSeconds(120);
    vi.mocked(harness.executor.verifyGatesAtCheckout).mockRejectedValueOnce(
      new Error("runner crashed"),
    );
    const attempt2 = await harness
      .reopen()
      .service.resumeIncomplete("runner-2");
    expect(attempt2[0].status).toBe("running");
    expect(attempt2[0].pendingStages).not.toContain("git_sync");
    expect(attempt2[0].pendingStages).toContain("gate_verify");
    expect(harness.vcs.removeDetachedCheckout).toHaveBeenCalledTimes(1);

    // Fault 3: lease expires, git_sync is skipped, gate_verify succeeds, learning_record throws.
    advanceSeconds(120);
    vi.mocked(harness.executor.recordLearningAtCheckout).mockRejectedValueOnce(
      new Error("sqlite busy"),
    );
    const attempt3 = await harness
      .reopen()
      .service.resumeIncomplete("runner-3");
    expect(attempt3[0].status).toBe("running");
    expect(harness.vcs.fetchBranch).toHaveBeenCalledTimes(2); // not re-run on attempt 3
    expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(2);
    expect(attempt3[0].pendingStages).toContain("learning_record");

    // Fault 4: lease expires, learning_record succeeds, Slack send times out -> uncertain / delivery_pending,
    // while branch_cleanup runs and succeeds independently.
    advanceSeconds(120);
    harness.notify.mockRejectedValueOnce(new Error("slack socket timeout"));
    const attempt4 = await harness
      .reopen()
      .service.resumeIncomplete("runner-4");
    expect(attempt4[0].status).toBe("delivery_pending");
    expect(attempt4[0].pendingStages).toEqual(["slack_delivery"]);
    expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(2); // skipped!
    expect(harness.executor.recordLearningAtCheckout).toHaveBeenCalledTimes(2);
    expect(harness.vcs.deleteRemoteBranchAtTip).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledTimes(1);

    // Fault 5: reconcile returns indeterminate -> stays delivery_pending, zero blind resends.
    advanceSeconds(120);
    const attempt5 = await harness
      .reopen()
      .service.resumeIncomplete("runner-5");
    expect(attempt5[0].status).toBe("delivery_pending");
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.reconcileDelivery).toHaveBeenCalledTimes(1);

    // Recovery: reconcile finds the already-delivered message -> completes without resending!
    advanceSeconds(120);
    harness.reconcileDelivery.mockResolvedValueOnce({
      status: "found",
      receipt: {
        delivered: true,
        channelId: "C1",
        messageTs: "1700000001.000100",
        threadTs: "1700000000.000000",
      },
    });
    const attempt6 = await harness
      .reopen()
      .service.resumeIncomplete("runner-6");
    expect(attempt6[0].status).toBe("completed");
    expect(attempt6[0].pendingStages).toEqual([]);
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.vcs.deleteRemoteBranchAtTip).toHaveBeenCalledTimes(1);
  });

  it("TR-003 converges branch_cleanup after crash following remote deletion", async () => {
    const harness = createHarness();
    const accepted = await harness.service.ingestWebhook({
      deliveryId: "del-cleanup-crash",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload()),
      webhookSecret: SECRET,
    });
    expect(accepted.accepted).toBe(true);

    // Simulate network drop right after remote branch deletion actually occurred.
    vi.mocked(harness.vcs.deleteRemoteBranchAtTip).mockRejectedValueOnce(
      new Error("connection reset after delete"),
    );
    const first = await harness.service.resumeIncomplete("runner-1");
    expect(first[0].status).toBe("running");
    expect(first[0].pendingStages).toEqual(["branch_cleanup"]);

    // On resume, remote branch is already gone -> already_deleted -> completed without re-deleting.
    advanceSeconds(120);
    vi.mocked(harness.vcs.getRemoteBranchSha).mockResolvedValueOnce(null);
    const second = await harness.reopen().service.resumeIncomplete("runner-2");
    expect(second[0].status).toBe("completed");
    expect(harness.vcs.deleteRemoteBranchAtTip).toHaveBeenCalledTimes(1);
  });

  it("TR-003 fences a stale harvest lease owner when a successor takes over", async () => {
    const harness = createHarness({ leaseDurationMs: 60_000 });
    await harness.service.ingestWebhook({
      deliveryId: "del-fence",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload()),
      webhookSecret: SECRET,
    });

    let resolveStaleGates!: (result: {
      passed: number;
      failed: number;
      total: number;
      failedTaskIds: string[];
    }) => void;
    vi.mocked(harness.executor.verifyGatesAtCheckout)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleGates = resolve;
          }),
      )
      .mockResolvedValueOnce({
        passed: 2,
        failed: 0,
        total: 2,
        failedTaskIds: [],
      });

    const staleRun = harness.service.resumeIncomplete("runner-1");
    await vi.waitFor(() =>
      expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(1),
    );

    // Lease expires; runner-2 takes over under epoch 2 and finishes cleanly.
    advanceSeconds(120);
    const successor = await harness.service.resumeIncomplete("runner-2");
    expect(successor[0].status).toBe("completed");
    expect(harness.executor.recordLearningAtCheckout).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.vcs.deleteRemoteBranchAtTip).toHaveBeenCalledTimes(1);

    // Stale runner-1 resolves gates; its stage transition is fenced and it runs NO later effects.
    resolveStaleGates({ passed: 2, failed: 0, total: 2, failedTaskIds: [] });
    await staleRun;

    expect(harness.executor.recordLearningAtCheckout).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.vcs.deleteRemoteBranchAtTip).toHaveBeenCalledTimes(1);
  });

  it("TR-004 records closed unmerged PR as terminal closed_unmerged without promoting phase or cleaning branch", async () => {
    const harness = createHarness();
    const intake = await harness.service.ingestWebhook({
      deliveryId: "del-closed",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload({ merged: false, mergeCommitSha: null })),
      webhookSecret: SECRET,
    });
    expect(intake.accepted).toBe(true);

    const summaries = await harness.service.resumeIncomplete("runner-1");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      status: "closed_unmerged",
      pendingStages: [],
      failedStages: [],
    });
    expect(harness.vcs.fetchBranch).not.toHaveBeenCalled();
    expect(harness.executor.verifyGatesAtCheckout).not.toHaveBeenCalled();
    expect(harness.notify).not.toHaveBeenCalled();
    expect(harness.vcs.deleteRemoteBranchAtTip).not.toHaveBeenCalled();
    expect(harness.executor.recordLearningAtCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        terminalEvent: "closed_unmerged",
        gatePassed: false,
      }),
    );

    const status = harness.store.getOperationsStatus(alphaProject.projectId);
    expect(status.harvest.closedUnmergedCount).toBe(1);
    expect(status.harvest.unresolvedGateFailures).toBe(0);
  });

  it("TR-004 records gate failure distinctly, skips phase promotion, and delivers harvest_gate_failed to feature thread", async () => {
    const harness = createHarness();
    await harness.service.ingestWebhook({
      deliveryId: "del-gate-fail",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload()),
      webhookSecret: SECRET,
    });
    vi.mocked(harness.executor.verifyGatesAtCheckout).mockResolvedValueOnce({
      passed: 1,
      failed: 1,
      total: 2,
      failedTaskIds: ["T002"],
    });

    const summaries = await harness.service.resumeIncomplete("runner-1");
    expect(summaries).toHaveLength(1);
    expect(summaries[0].status).toBe("gate_failed");
    expect(summaries[0].failedStages).toContain("gate_verify");
    expect(harness.executor.recordLearningAtCheckout).not.toHaveBeenCalled();
    expect(harness.vcs.deleteRemoteBranchAtTip).not.toHaveBeenCalled();

    // Gate failure notice is delivered to the project's feature thread.
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: alphaProject.projectId,
        channel: "C1",
        threadTs: "1700000000.000000",
        text: expect.stringContaining("T002"),
      }),
    );

    const status = harness.store.getOperationsStatus(alphaProject.projectId);
    expect(status.harvest.unresolvedGateFailures).toBe(1);
    expect(status.harvest.closedUnmergedCount).toBe(0);
  });

  it("TR-004 blocks remote branch cleanup when the remote tip moved past expectedHeadSha", async () => {
    const harness = createHarness();
    await harness.service.ingestWebhook({
      deliveryId: "del-tip-moved",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload()),
      webhookSecret: SECRET,
    });
    vi.mocked(harness.vcs.getRemoteBranchSha).mockResolvedValueOnce(MOVED_SHA);

    const summaries = await harness.service.resumeIncomplete("runner-1");
    expect(summaries[0]).toMatchObject({
      status: "cleanup_blocked",
      failedStages: ["branch_cleanup"],
    });
    expect(harness.vcs.deleteRemoteBranchAtTip).not.toHaveBeenCalled();
    expect(
      harness.store.getOperationsStatus(alphaProject.projectId).harvest
        .blockedCleanups,
    ).toBe(1);
  });

  it("TR-004 blocks branch cleanup when atomic leased deletion detects tip movement", async () => {
    const harness = createHarness();
    await harness.service.ingestWebhook({
      deliveryId: "del-tip-race",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload()),
      webhookSecret: SECRET,
    });
    vi.mocked(harness.vcs.deleteRemoteBranchAtTip).mockResolvedValueOnce({
      deleted: false,
      reason: "tip_moved",
    });

    const summaries = await harness.service.resumeIncomplete("runner-1");
    expect(summaries[0]).toMatchObject({
      status: "cleanup_blocked",
      failedStages: ["branch_cleanup"],
    });
  });

  it("scopes manual local commit harvest across discovered phases, retries idempotently, and skips Slack and remote delete", async () => {
    const harness = createHarness();
    vi.mocked(harness.executor.discoverPhasesAtCheckout).mockResolvedValue([
      "phase-01",
      "phase-02",
    ]);

    const first = await harness.service.runManualHarvest({
      project: alphaProject,
      featureId: "049-durable",
      commitSha: MERGE_SHA,
      updateLocalTaskState: true,
      ownerId: "cli-1",
    });
    expect(first).toHaveLength(2);
    expect(first.every((s) => s.status === "completed")).toBe(true);
    expect(harness.notify).not.toHaveBeenCalled();
    expect(harness.vcs.deleteRemoteBranchAtTip).not.toHaveBeenCalled();
    expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(2);

    // Retry later (clock advanced) reuses stable scoped delivery IDs without conflict or re-execution.
    advanceSeconds(300);
    const second = await harness.service.runManualHarvest({
      project: alphaProject,
      featureId: "049-durable",
      commitSha: MERGE_SHA,
      updateLocalTaskState: true,
      ownerId: "cli-2",
    });
    expect(second.map((s) => s.operationId)).toEqual(
      first.map((s) => s.operationId),
    );
    expect(second.every((s) => s.deduplicatedTransport)).toBe(true);
    expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(2);
  });

  it("TR-002 rejects conflicting deliveryId payloads with HTTP 400 and correlates local-then-PR merges with late branch cleanup", async () => {
    const harness = createHarness();
    vi.mocked(harness.executor.discoverPhasesAtCheckout).mockResolvedValue([
      "phase-01",
    ]);

    // 1. Local manual commit completes without PR facts (branch_cleanup is skipped_no_target).
    const local = await harness.service.runManualHarvest({
      project: alphaProject,
      featureId: "049-durable",
      phaseId: "phase-01",
      commitSha: MERGE_SHA,
      updateLocalTaskState: false,
      ownerId: "cli-1",
    });
    expect(local).toHaveLength(1);
    expect(local[0].status).toBe("completed");
    expect(harness.vcs.deleteRemoteBranchAtTip).not.toHaveBeenCalled();

    // 2. Verified merged PR arrives later for the same commit -> reuses operationId and activates late branch_cleanup.
    const webhook = await harness.service.ingestWebhook({
      deliveryId: "del-late-pr",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload()),
      webhookSecret: SECRET,
    });
    expect(webhook.accepted).toBe(true);
    if (!webhook.accepted) return;
    expect(webhook.summary.operationId).toBe(local[0].operationId);
    expect(webhook.summary.deduplicatedWork).toBe(true);

    // Conflicting payload on the same deliveryId returns HTTP 400.
    const conflict = await harness.service.ingestWebhook({
      deliveryId: "del-late-pr",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload({ prNumber: 99 })),
      webhookSecret: SECRET,
    });
    expect(conflict).toEqual({
      accepted: false,
      httpStatus: 400,
      reason: "DELIVERY_ID_CONFLICT",
    });

    // Resume runs ONLY the newly activated branch_cleanup stage without re-running gates.
    advanceSeconds(120);
    const resumed = await harness.service.resumeIncomplete("runner-1");
    expect(resumed).toHaveLength(1);
    expect(resumed[0].operationId).toBe(local[0].operationId);
    expect(resumed[0].status).toBe("completed");
    expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(1);
    expect(harness.vcs.deleteRemoteBranchAtTip).toHaveBeenCalledTimes(1);
  });

  it("TR-003 resends once with the same clientMetadataKey after confirmed_absent reconciliation", async () => {
    const harness = createHarness();
    await harness.service.ingestWebhook({
      deliveryId: "del-resend",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload()),
      webhookSecret: SECRET,
    });

    harness.notify.mockRejectedValueOnce(new Error("transient timeout"));
    const first = await harness.service.resumeIncomplete("runner-1");
    expect(first[0].status).toBe("delivery_pending");
    const firstKey = harness.notify.mock.calls[0]?.[0]?.clientMetadataKey;
    expect(firstKey).toBeTruthy();

    advanceSeconds(120);
    harness.reconcileDelivery.mockResolvedValueOnce({
      status: "confirmed_absent",
    });
    const second = await harness.reopen().service.resumeIncomplete("runner-2");
    expect(second[0].status).toBe("completed");
    expect(harness.notify).toHaveBeenCalledTimes(2);
    expect(harness.notify.mock.calls[1]?.[0]?.clientMetadataKey).toBe(firstKey);
  });

  it("TR-002 scopes whole-feature merged PRs and enforces requested phase coverage", async () => {
    const harness = createHarness();
    vi.mocked(harness.executor.discoverPhasesAtCheckout).mockResolvedValue([
      "phase-01",
      "phase-02",
    ]);
    vi.mocked(harness.github.getPullRequest).mockResolvedValue(
      prFact({ headBranch: "feat/049-durable", prNumber: 55 }),
    );

    await expect(
      harness.service.runManualHarvest({
        project: alphaProject,
        featureId: "049-durable",
        phaseId: "phase-99",
        prNumber: 55,
        updateLocalTaskState: false,
        ownerId: "cli-1",
      }),
    ).rejects.toThrow(/not covered/i);

    const single = await harness.service.runManualHarvest({
      project: alphaProject,
      featureId: "049-durable",
      phaseId: "phase-02",
      prNumber: 55,
      updateLocalTaskState: false,
      ownerId: "cli-1",
    });
    expect(single).toHaveLength(1);
    expect(single[0].status).toBe("completed");
    expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ phaseId: "phase-02" }),
    );
  });

  it("routes harvestFeature through DurableHarvestService and HarvestExecutionAdapter on a real enrolled git checkout", async () => {
    const repoDir = alphaProject.localRoot!;
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    execFileSync("git", ["checkout", "-q", "-b", "main"], { cwd: repoDir });

    const featureDir = join(repoDir, "specs", "049-real");
    mkdirSync(join(featureDir, ".gwrk", "runs"), { recursive: true });
    writeFileSync(
      join(featureDir, "plan.md"),
      "# Plan\n\n### Phase 1: Durable core\n\n**Story Points**: 3 SP\n",
    );
    writeFileSync(
      join(featureDir, ".gwrk", "tasks.json"),
      JSON.stringify(
        {
          featureId: "049-real",
          createdAt: time,
          phases: [
            {
              id: "phase-01",
              title: "Durable core",
              tasks: [
                {
                  id: "T001",
                  title: "Pass gate",
                  description: "",
                  status: "open",
                  gateScript: "true",
                },
              ],
            },
          ],
        },
        null,
        2,
      ),
    );
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "feat: add 049-real"], {
      cwd: repoDir,
    });
    const commitSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();

    // Verify adapter discovers phases and records evidence directly.
    const adapter = createHarvestExecutionAdapter({ db });
    expect(await adapter.discoverPhasesAtCheckout(repoDir, "049-real")).toEqual(
      ["phase-01"],
    );

    // Run harvestFeature routed through DurableHarvestService on the real enrolled repo.
    await harvestFeature(
      repoDir,
      {
        featureId: "049-real",
        phaseId: "phase-01",
        prNumber: 0,
        prUrl: "",
        mergeCommitSha: commitSha,
        mergedAt: time,
        mergedBy: "manual",
        status: "merged",
      },
      { db, project: alphaProject, updateLocalTaskState: false },
    );

    const gates = getGateResults(
      "049-real",
      "phase-01",
      alphaProject.projectId,
      db,
    );
    expect(gates).toHaveLength(1);
    expect(gates[0].passed).toBe(1);
    const runs = listRuns("049-real", alphaProject.projectId, db);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("merged");
    expect(runs[0].merge_commit_sha).toBe(commitSha);
  });

  it("FR-003 harvestFeature does not mutate git history via finalizeLogs when updateLocalTaskState is false", async () => {
    const repoDir = alphaProject.localRoot!;
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    execFileSync("git", ["checkout", "-q", "-b", "main"], { cwd: repoDir });
    writeFileSync(
      join(repoDir, ".gwrkrc.json"),
      JSON.stringify({ project: { name: "alpha" } }),
    );

    const featureDir = join(repoDir, "specs", "049-local-sync");
    const runsDir = join(featureDir, ".gwrk", "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(
      join(featureDir, "plan.md"),
      "# Plan\n\n### Phase 1: Durable core\n\n**Story Points**: 2 SP\n",
    );
    writeFileSync(
      join(featureDir, ".gwrk", "tasks.json"),
      JSON.stringify(
        {
          featureId: "049-local-sync",
          createdAt: time,
          phases: [
            {
              id: "phase-01",
              title: "Durable core",
              tasks: [
                {
                  id: "T001",
                  title: "Pass gate",
                  description: "",
                  status: "open",
                  gateScript: "true",
                },
              ],
            },
          ],
        },
        null,
        2,
      ),
    );
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "feat: add 049-local-sync"], {
      cwd: repoDir,
    });
    const commitSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();

    // Add an untracked log file to verify updateLocalTaskState: false does not commit to projectPath.
    writeFileSync(join(runsDir, "2026-1-phase01-claude.log"), "log-body");
    await harvestFeature(
      repoDir,
      {
        featureId: "049-local-sync",
        phaseId: "phase-01",
        prNumber: 0,
        prUrl: "",
        mergeCommitSha: commitSha,
        mergedAt: time,
        mergedBy: "manual",
        status: "merged",
      },
      { db, project: alphaProject, updateLocalTaskState: false },
    );
    const headAfterReadOnly = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    expect(headAfterReadOnly).toBe(commitSha);
  });

  it("FR-006 updates local tasks.json when harvestFeature runs with updateLocalTaskState: true on an enrolled checkout", async () => {
    const repoDir = alphaProject.localRoot!;
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    execFileSync("git", ["checkout", "-q", "-b", "main"], { cwd: repoDir });
    writeFileSync(
      join(repoDir, ".gwrkrc.json"),
      JSON.stringify({ project: { name: "alpha" } }),
    );

    const featureDir = join(repoDir, "specs", "049-local-write");
    mkdirSync(join(featureDir, ".gwrk", "runs"), { recursive: true });
    writeFileSync(
      join(featureDir, "plan.md"),
      "# Plan\n\n### Phase 1: Durable core\n\n**Story Points**: 2 SP\n",
    );
    const tasksPath = join(featureDir, ".gwrk", "tasks.json");
    writeFileSync(
      tasksPath,
      JSON.stringify(
        {
          featureId: "049-local-write",
          createdAt: time,
          phases: [
            {
              id: "phase-01",
              title: "Durable core",
              tasks: [
                {
                  id: "T001",
                  title: "Pass gate",
                  description: "",
                  status: "open",
                  gateScript: "true",
                },
              ],
            },
          ],
        },
        null,
        2,
      ),
    );
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "feat: add 049-local-write"], {
      cwd: repoDir,
    });
    const commitSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();

    await harvestFeature(
      repoDir,
      {
        featureId: "049-local-write",
        phaseId: "phase-01",
        prNumber: 0,
        prUrl: "",
        mergeCommitSha: commitSha,
        mergedAt: time,
        mergedBy: "manual",
        status: "merged",
      },
      { db, project: alphaProject, updateLocalTaskState: true },
    );
    const { readFileSync } = await import("node:fs");
    const updatedTasks = JSON.parse(readFileSync(tasksPath, "utf8"));
    expect(updatedTasks.phases[0].tasks[0].status).toBe("completed");
  });

  it("FR-002 rejects manual local harvest when configured trunkBranch cannot be resolved instead of falling back to HEAD", async () => {
    const harness = createHarness();
    const developProject: EnrolledProject = {
      ...alphaProject,
      trunkBranch: "develop",
    };
    harness.registry.enrollProject(developProject);

    vi.mocked(harness.vcs.resolveRefSha).mockImplementation(
      async (_cwd, ref) => (ref === "develop" ? null : MERGE_SHA),
    );

    await expect(
      harness.service.runManualHarvest({
        project: developProject,
        featureId: "049-durable",
        phaseId: "phase-01",
        updateLocalTaskState: false,
        ownerId: "cli-1",
      }),
    ).rejects.toThrow(/trunk|develop/i);
  });

  it("TR-002 pollProject does not advance the harvest cursor past a PR whose intake failed", async () => {
    const harness = createHarness();
    // Seed PR #42 via webhook with HEAD_SHA.
    await harness.service.ingestWebhook({
      deliveryId: "del-seed-42",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload({ prNumber: 42, headSha: HEAD_SHA })),
      webhookSecret: SECRET,
    });

    // Poller observes PR #42 with conflicting headSha (causing HARVEST_IDENTITY_MISMATCH)
    // followed by PR #43 at a later timestamp.
    vi.mocked(harness.github.listTerminalPullRequests).mockResolvedValueOnce([
      prFact({
        prNumber: 42,
        headSha: MOVED_SHA,
        mergedAt: "2026-11-18T00:02:00.000Z",
      }),
      prFact({
        prNumber: 43,
        mergeCommitSha: "d".repeat(40),
        mergedAt: "2026-11-18T00:03:00.000Z",
      }),
    ]);

    await expect(
      harness.service.pollProject(alphaProject, "poller-1"),
    ).rejects.toThrow(/HARVEST_IDENTITY_MISMATCH|intake/i);

    const cursor = harness.store.getHarvestCursor(alphaProject.projectId);
    expect(cursor?.lastTerminalAt).not.toBe("2026-11-18T00:03:00.000Z");
    expect(cursor?.lastError).toBeTruthy();
  });

  it("TR-003 renews harvest lease via heartbeatHarvestLease so long-running gate verification completes without LEASE_EXPIRED", async () => {
    const harness = createHarness({ leaseDurationMs: 60 });
    await harness.service.ingestWebhook({
      deliveryId: "del-long-gate",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload()),
      webhookSecret: SECRET,
    });

    const heartbeatSpy = vi.spyOn(harness.store, "heartbeatHarvestLease");
    vi.mocked(harness.executor.verifyGatesAtCheckout).mockImplementationOnce(
      async () => {
        // Simulate gate work taking longer than leaseDurationMs (60ms) while clock advances.
        for (let i = 0; i < 4; i++) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          time = new Date(Date.parse(time) + 25).toISOString();
        }
        return { passed: 2, failed: 0, total: 2, failedTaskIds: [] };
      },
    );

    const summaries = await harness.service.resumeIncomplete("runner-1");
    expect(heartbeatSpy).toHaveBeenCalled();
    expect(summaries[0].status).toBe("completed");
  });

  it("FR-004 preserves accepted dispatch recipient on manual PR harvest and whole-feature webhook harvest", async () => {
    const harness = createHarness();
    // Accept a dispatch with an actorUserId on its Slack recipient.
    harness.store.acceptDispatch({
      projectId: alphaProject.projectId,
      featureId: "049-durable",
      phaseId: "phase-01",
      backend: "claude",
      trunkBranch: "main",
      recipient: {
        projectId: alphaProject.projectId,
        surface: "slack",
        workspaceId: "W1",
        channelId: "C1",
        actorUserId: "U_DISPATCHER",
      },
      newOperationId: "disp-recipient-1",
      nowIso: time,
    });

    const manual = await harness.service.runManualHarvest({
      project: alphaProject,
      featureId: "049-durable",
      phaseId: "phase-01",
      prNumber: 42,
      updateLocalTaskState: false,
      ownerId: "cli-1",
    });
    expect(manual[0].status).toBe("completed");
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        recipient: expect.objectContaining({
          actorUserId: "U_DISPATCHER",
        }),
      }),
    );

    // Whole-feature webhook harvest resolves scoped phases before selecting the dispatch recipient.
    harness.notify.mockClear();
    vi.mocked(harness.executor.discoverPhasesAtCheckout).mockResolvedValueOnce([
      "phase-01",
      "phase-02",
    ]);
    harness.store.acceptDispatch({
      projectId: alphaProject.projectId,
      featureId: "049-whole",
      phaseId: "phase-02",
      backend: "claude",
      trunkBranch: "main",
      recipient: {
        projectId: alphaProject.projectId,
        surface: "slack",
        workspaceId: "W1",
        channelId: "C1",
        actorUserId: "U_WHOLE_DISPATCHER",
      },
      newOperationId: "disp-recipient-whole",
      nowIso: time,
    });

    const webhook = await harness.service.ingestWebhook({
      deliveryId: "del-whole-recipient",
      eventType: "pull_request",
      ...signWebhook(
        prWebhookPayload({
          prNumber: 44,
          headBranch: "feat/049-whole",
          mergeCommitSha: "e".repeat(40),
        }),
      ),
      webhookSecret: SECRET,
    });
    expect(webhook.accepted).toBe(true);
    const resumed = await harness.service.resumeIncomplete("runner-whole");
    expect(resumed.length).toBeGreaterThanOrEqual(2);
    expect(resumed.every((s) => s.status === "completed")).toBe(true);
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        recipient: expect.objectContaining({
          actorUserId: "U_WHOLE_DISPATCHER",
        }),
      }),
    );
  });

  it("FR-003 HarvestExecutionAdapter.recordLearningAtCheckout records a distinct merged run for a new local commit instead of matching an earlier commit", async () => {
    const repoDir = alphaProject.localRoot!;
    const featureDir = join(repoDir, "specs", "049-two-commits");
    mkdirSync(join(featureDir, ".gwrk", "runs"), { recursive: true });

    const adapter = createHarvestExecutionAdapter({ db });
    const first = await adapter.recordLearningAtCheckout({
      checkoutDir: repoDir,
      projectId: alphaProject.projectId,
      featureId: "049-two-commits",
      phaseId: "phase-01",
      prNumber: null,
      prUrl: null,
      terminalEvent: "merged",
      mergeCommitSha: "1".repeat(40),
      terminalAt: "2026-11-18T00:01:00.000Z",
      gatePassed: true,
    });
    const second = await adapter.recordLearningAtCheckout({
      checkoutDir: repoDir,
      projectId: alphaProject.projectId,
      featureId: "049-two-commits",
      phaseId: "phase-01",
      prNumber: null,
      prUrl: null,
      terminalEvent: "merged",
      mergeCommitSha: "2".repeat(40),
      terminalAt: "2026-11-18T00:02:00.000Z",
      gatePassed: true,
    });

    expect(first.linkedRunId).not.toBeNull();
    expect(second.linkedRunId).not.toBeNull();
    expect(second.linkedRunId).not.toBe(first.linkedRunId);
    const runs = listRuns("049-two-commits", alphaProject.projectId, db);
    expect(runs.map((r) => r.merge_commit_sha).sort()).toEqual([
      "1".repeat(40),
      "2".repeat(40),
    ]);
  });

  it("FR-004 harvestFeature preserves default Slack and accepted dispatch recipient when options.recipient is omitted", async () => {
    const harness = createHarness();
    harness.store.acceptDispatch({
      projectId: alphaProject.projectId,
      featureId: "049-durable",
      phaseId: "phase-01",
      backend: "claude",
      trunkBranch: "main",
      recipient: {
        projectId: alphaProject.projectId,
        surface: "slack",
        workspaceId: "W1",
        channelId: "C1",
        actorUserId: "U_HARVEST_FEATURE",
      },
      newOperationId: "disp-harvest-feature-1",
      nowIso: time,
    });

    await harvestFeature(
      alphaProject.localRoot!,
      {
        featureId: "049-durable",
        phaseId: "phase-01",
        prNumber: 42,
        prUrl: "https://github.com/acme/alpha/pull/42",
        mergeCommitSha: MERGE_SHA,
        mergedAt: time,
        mergedBy: "github",
        status: "merged",
      },
      {
        durableService: harness.service,
        project: alphaProject,
        updateLocalTaskState: false,
      },
    );

    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: alphaProject.projectId,
        channel: "C1",
        recipient: expect.objectContaining({
          actorUserId: "U_HARVEST_FEATURE",
        }),
      }),
    );

    // Explicit recipient: null still suppresses Slack delivery.
    vi.mocked(harness.github.getPullRequest).mockResolvedValueOnce(
      prFact({ prNumber: 45, mergeCommitSha: "f".repeat(40) }),
    );
    await harvestFeature(
      alphaProject.localRoot!,
      {
        featureId: "049-durable",
        phaseId: "phase-01",
        prNumber: 45,
        prUrl: "https://github.com/acme/alpha/pull/45",
        mergeCommitSha: "f".repeat(40),
        mergedAt: time,
        mergedBy: "github",
        status: "merged",
      },
      {
        durableService: harness.service,
        project: alphaProject,
        recipient: null,
        updateLocalTaskState: false,
      },
    );
    expect(harness.notify).toHaveBeenCalledTimes(1);
  });

  it("passes a scoped harvest record recipient through the durable compatibility entry point", async () => {
    const harness = createHarness();
    const recipient = {
      projectId: alphaProject.projectId,
      surface: "slack" as const,
      workspaceId: "W1",
      channelId: "C1",
      actorUserId: "U_RECORD_RECIPIENT",
    };
    await harvestFeature(
      alphaProject.localRoot!,
      {
        projectId: alphaProject.projectId,
        recipient,
        featureId: "049-durable",
        phaseId: "phase-01",
        prNumber: 42,
        prUrl: "https://github.com/acme/alpha/pull/42",
        mergeCommitSha: MERGE_SHA,
        mergedAt: time,
        mergedBy: "github",
        status: "merged",
      },
      {
        durableService: harness.service,
        project: alphaProject,
        updateLocalTaskState: false,
      },
    );
    expect(harness.notify).toHaveBeenCalledOnce();
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: alphaProject.projectId,
        recipient: expect.objectContaining({
          actorUserId: "U_RECORD_RECIPIENT",
        }),
      }),
    );
  });

  it("FR-004 harvestFeature falls back to enrolled project default Slack recipient when options.recipient is omitted without a dispatch", async () => {
    const harness = createHarness();
    vi.mocked(harness.github.getPullRequest).mockResolvedValueOnce(
      prFact({
        prNumber: 46,
        headBranch: "feat/049-default-slack-phase-01",
        mergeCommitSha: "e".repeat(40),
      }),
    );

    await harvestFeature(
      alphaProject.localRoot!,
      {
        featureId: "049-default-slack",
        phaseId: "phase-01",
        prNumber: 46,
        prUrl: "https://github.com/acme/alpha/pull/46",
        mergeCommitSha: "e".repeat(40),
        mergedAt: time,
        mergedBy: "github",
        status: "merged",
      },
      {
        durableService: harness.service,
        project: alphaProject,
        updateLocalTaskState: false,
      },
    );

    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: alphaProject.projectId,
        channel: "C1",
        recipient: expect.objectContaining({
          projectId: alphaProject.projectId,
          surface: "slack",
          workspaceId: "W1",
          channelId: "C1",
        }),
      }),
    );
  });

  describe("historical harvest replay on new enrollment baseline", () => {
    it("first poll on newly enrolled repository does not execute gates or send completion notices for merges before enrollment", async () => {
      const harness = createHarness();
      vi.mocked(harness.github.listTerminalPullRequests).mockResolvedValueOnce([
        prFact({
          prNumber: 40,
          merged: true,
          mergedAt: "2026-11-17T22:00:00.000Z",
          closedAt: "2026-11-17T22:00:00.000Z",
        }),
        prFact({
          prNumber: 41,
          merged: true,
          mergedAt: "2026-11-17T23:00:00.000Z",
          closedAt: "2026-11-17T23:00:00.000Z",
        }),
        prFact({
          prNumber: 42,
          merged: false,
          mergeCommitSha: null,
          mergedAt: null,
          closedAt: "2026-11-17T23:30:00.000Z",
        }),
      ]);

      const polled = await harness.service.pollProject(
        alphaProject,
        "poller-1",
      );

      expect(harness.executor.verifyGatesAtCheckout).not.toHaveBeenCalled();
      expect(harness.notify).not.toHaveBeenCalled();
      expect(harness.github.listTerminalPullRequests).toHaveBeenCalledWith(
        expect.objectContaining({
          sinceIso: alphaProject.createdAt,
        }),
      );
      expect(polled).toHaveLength(0);
      const outboxCount = db
        .prepare(
          "SELECT COUNT(*) AS count FROM notification_outbox WHERE project_id = ?",
        )
        .get(alphaProject.projectId) as { count: number };
      expect(outboxCount.count).toBe(0);
    });

    it("preserves recovery of post-enrollment offline merges when poller starts later", async () => {
      const harness = createHarness();
      vi.mocked(harness.github.listTerminalPullRequests).mockResolvedValueOnce([
        prFact({
          prNumber: 43,
          merged: true,
          mergedAt: "2026-11-18T00:30:00.000Z",
          closedAt: "2026-11-18T00:30:00.000Z",
        }),
      ]);

      const polled = await harness.service.pollProject(
        alphaProject,
        "poller-1",
      );

      expect(polled).toHaveLength(1);
      expect(polled[0].status).toBe("completed");
      expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(1);
      expect(harness.notify).toHaveBeenCalledTimes(1);
      expect(
        harness.store.getHarvestCursor(alphaProject.projectId),
      ).toMatchObject({
        lastTerminalAt: "2026-11-18T00:30:00.000Z",
        lastPrNumber: 43,
        lastError: null,
      });
    });

    it("preserves already accepted operations across enrollment and poller convergence", async () => {
      const harness = createHarness();
      const signed = signWebhook(
        prWebhookPayload({
          prNumber: 44,
          mergedAt: "2026-11-18T00:10:00.000Z",
        }),
      );
      const firstWebhook = await harness.service.ingestWebhook({
        deliveryId: "del-44",
        eventType: "pull_request",
        ...signed,
        webhookSecret: SECRET,
      });
      expect(firstWebhook.accepted).toBe(true);

      await harness.service.resumeIncomplete("runner-1");
      expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(1);
      expect(harness.notify).toHaveBeenCalledTimes(1);

      vi.mocked(harness.github.listTerminalPullRequests).mockResolvedValueOnce([
        prFact({
          prNumber: 44,
          merged: true,
          mergedAt: "2026-11-18T00:10:00.000Z",
        }),
      ]);

      const polled = await harness.service.pollProject(
        alphaProject,
        "poller-1",
      );
      expect(polled).toHaveLength(1);
      expect(polled[0].deduplicatedWork).toBe(true);
      expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(1);
      expect(harness.notify).toHaveBeenCalledTimes(1);
    });

    it("preserves project isolation so historical replay policy is scoped per project", async () => {
      const harness = createHarness();
      const betaLate: EnrolledProject = {
        ...betaProject,
        createdAt: "2026-11-18T02:00:00.000Z",
        updatedAt: "2026-11-18T02:00:00.000Z",
      };
      harness.registry.enrollProject(betaLate);

      vi.mocked(harness.github.listTerminalPullRequests)
        .mockResolvedValueOnce([
          prFact({
            repoSlug: "acme/alpha",
            prNumber: 50,
            merged: true,
            mergedAt: "2026-11-18T01:00:00.000Z",
          }),
        ])
        .mockResolvedValueOnce([
          prFact({
            repoSlug: "acme/beta",
            prNumber: 60,
            merged: true,
            mergedAt: "2026-11-18T01:00:00.000Z",
          }),
        ]);

      const alphaPolled = await harness.service.pollProject(
        alphaProject,
        "poller-alpha",
      );
      expect(alphaPolled).toHaveLength(1);
      expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(1);
      expect(harness.notify).toHaveBeenCalledTimes(1);

      const betaPolled = await harness.service.pollProject(
        betaLate,
        "poller-beta",
      );
      expect(harness.github.listTerminalPullRequests).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sinceIso: betaLate.createdAt,
        }),
      );
      expect(betaPolled).toHaveLength(0);
      expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(1);
      expect(harness.notify).toHaveBeenCalledTimes(1);

      const betaOutbox = db
        .prepare(
          "SELECT COUNT(*) AS count FROM notification_outbox WHERE project_id = ?",
        )
        .get(betaLate.projectId) as { count: number };
      expect(betaOutbox.count).toBe(0);
    });

    it("handles same-time events and orders concurrent same-timestamp pull requests deterministically", async () => {
      const harness = createHarness();
      const sameTimestamp = "2026-11-18T00:15:00.000Z";
      vi.mocked(harness.github.listTerminalPullRequests).mockResolvedValueOnce([
        prFact({
          prNumber: 72,
          mergeCommitSha: "2".repeat(40),
          mergedAt: sameTimestamp,
        }),
        prFact({
          prNumber: 71,
          mergeCommitSha: "1".repeat(40),
          mergedAt: sameTimestamp,
        }),
      ]);

      const polled = await harness.service.pollProject(
        alphaProject,
        "poller-1",
      );
      expect(polled).toHaveLength(2);
      expect(polled[0].workKey).toContain("71");
      expect(polled[1].workKey).toContain("72");
      expect(
        harness.store.getHarvestCursor(alphaProject.projectId),
      ).toMatchObject({
        lastTerminalAt: sameTimestamp,
        lastPrNumber: 72,
        lastError: null,
      });
    });

    it("preserves inclusive enrollment boundary so merge exactly at enrollment timestamp is harvested", async () => {
      const harness = createHarness();
      vi.mocked(harness.github.listTerminalPullRequests).mockResolvedValueOnce([
        prFact({
          prNumber: 45,
          merged: true,
          mergedAt: alphaProject.createdAt,
          closedAt: alphaProject.createdAt,
        }),
      ]);

      const polled = await harness.service.pollProject(
        alphaProject,
        "poller-1",
      );

      expect(polled).toHaveLength(1);
      expect(polled[0].status).toBe("completed");
      expect(harness.executor.verifyGatesAtCheckout).toHaveBeenCalledTimes(1);
      expect(harness.notify).toHaveBeenCalledTimes(1);
      expect(
        harness.store.getHarvestCursor(alphaProject.projectId),
      ).toMatchObject({
        lastTerminalAt: alphaProject.createdAt,
        lastPrNumber: 45,
        lastError: null,
      });
    });

    it("does not discover pre-enrollment work when an existing cursor predates enrollment", async () => {
      const harness = createHarness();
      harness.store.saveHarvestCursor({
        projectId: alphaProject.projectId,
        lastPolledAt: "2026-11-17T12:00:00.000Z",
        lastTerminalAt: "2026-11-17T12:00:00.000Z",
        lastPrNumber: 10,
        lastError: null,
      });

      vi.mocked(harness.github.listTerminalPullRequests).mockResolvedValueOnce([
        prFact({
          prNumber: 20,
          merged: true,
          mergedAt: "2026-11-17T18:00:00.000Z",
          closedAt: "2026-11-17T18:00:00.000Z",
        }),
      ]);

      const polled = await harness.service.pollProject(
        alphaProject,
        "poller-1",
      );

      expect(harness.github.listTerminalPullRequests).toHaveBeenCalledWith(
        expect.objectContaining({
          sinceIso: alphaProject.createdAt,
        }),
      );
      expect(polled).toHaveLength(0);
      expect(harness.executor.verifyGatesAtCheckout).not.toHaveBeenCalled();
      expect(harness.notify).not.toHaveBeenCalled();
    });

    it("rejects polling when project enrollment timestamp is invalid", async () => {
      const harness = createHarness();
      const invalidProject = {
        ...alphaProject,
        createdAt: "invalid-date",
      } as unknown as EnrolledProject;

      await expect(
        harness.service.pollProject(invalidProject, "poller-1"),
      ).rejects.toThrow("Invalid project enrollment timestamp");
    });
  });
});

it.each([false, true])(
  "keeps private codex harvest receipts scoped and deduplicated with gateFailure=%s",
  async (gateFailure) => {
    const harness = createHarness();
    alphaProject = harness.registry.enrollProject({
      ...alphaProject,
      trunkBranch: "main",
      branchPrefix: "codex/",
      notificationPolicy: "metadata-only",
    });
    vi.mocked(harness.executor.recordLearningAtCheckout).mockResolvedValue({
      linkedRunId: null,
      forecastMissing: false,
      summaryText: "PRIVATE_SUMMARY_SENTINEL 123.45 /private/evidence",
      blocks: [{ text: "PRIVATE_BLOCK_SENTINEL" }],
    });
    if (gateFailure)
      vi.mocked(harness.executor.verifyGatesAtCheckout).mockResolvedValue({
        passed: 0,
        failed: 1,
        total: 1,
        failedTaskIds: ["PRIVATE_TASK_SENTINEL"],
      });
    const payload = prWebhookPayload({
      baseBranch: "main",
      headBranch: "codex/049-durable-phase-01",
    });
    const signed = signWebhook(payload);
    const intake = await harness.service.ingestWebhook({
      deliveryId: "private-codex",
      eventType: "pull_request",
      ...signed,
      webhookSecret: SECRET,
    });
    expect(intake.accepted).toBe(true);
    await harness.service.resumeIncomplete("runner-private");
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(harness.notify.mock.calls)).not.toContain("PRIVATE");
    const stored = db
      .prepare(
        "SELECT payload_json FROM notification_outbox WHERE project_id = ?",
      )
      .all(alphaProject.projectId);
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain("PRIVATE");
    await harness.service.ingestWebhook({
      deliveryId: "private-codex",
      eventType: "pull_request",
      ...signed,
      webhookSecret: SECRET,
    });
    await harness.service.resumeIncomplete("runner-private-replay");
    if (!gateFailure) {
      const fact = prFact({
        baseBranch: "main",
        headBranch: "codex/049-durable-phase-01",
      });
      vi.mocked(harness.github.listTerminalPullRequests).mockResolvedValueOnce([
        fact,
      ]);
      const polled = await harness.service.pollProject(
        alphaProject,
        "poll-private",
      );
      expect(polled).toHaveLength(1);
      expect(polled[0].status).toBe("completed");
      vi.mocked(harness.github.getPullRequest).mockResolvedValueOnce(fact);
      const manual = await harness.service.runManualHarvest({
        project: alphaProject,
        featureId: "049-durable",
        phaseId: "phase-01",
        prNumber: 42,
        updateLocalTaskState: false,
        ownerId: "cli-private",
      });
      expect(manual).toHaveLength(1);
      expect(manual[0].status).toBe("completed");
    }

    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.notify.mock.calls[0][0]).toMatchObject({
      projectId: alphaProject.projectId,
      recipient: expect.objectContaining({
        channelId: "C1",
        workspaceId: "W1",
      }),
    });
  },
);

describe("FR-003: post-harvest PlanStore sync via HarvestExecutionPort", () => {
  it("FR-003: syncs PlanStore after successful merged harvest", async () => {
    const harness = createHarness();
    const syncPlanFromTrunk = vi.fn().mockResolvedValue(undefined);
    harness.executor.syncPlanFromTrunk = syncPlanFromTrunk;

    const intake = await harness.service.ingestWebhook({
      deliveryId: "del-056-merged-sync",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload({ merged: true })),
      webhookSecret: SECRET,
    });
    expect(intake.accepted).toBe(true);

    const summaries = await harness.service.resumeIncomplete("runner-056");
    expect(summaries).toHaveLength(1);
    expect(summaries[0].status).toBe("completed");
    expect(syncPlanFromTrunk).toHaveBeenCalledWith({
      projectRoot: alphaProject.localRoot,
      projectId: alphaProject.projectId,
      trunkBranch: alphaProject.trunkBranch,
    });
  });

  it("FR-003: skips syncPlanFromTrunk on closed_unmerged and gate_failed", async () => {
    const harness = createHarness();
    const syncMock = vi.fn().mockResolvedValue(undefined);
    harness.executor.syncPlanFromTrunk = syncMock;

    const closedIntake = await harness.service.ingestWebhook({
      deliveryId: "del-056-closed",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload({ merged: false })),
      webhookSecret: SECRET,
    });
    expect(closedIntake.accepted).toBe(true);
    const closedSummaries =
      await harness.service.resumeIncomplete("runner-056-closed");
    expect(closedSummaries[0].status).toBe("closed_unmerged");
    expect(syncMock).not.toHaveBeenCalled();

    vi.mocked(harness.executor.verifyGatesAtCheckout).mockResolvedValueOnce({
      passed: 0,
      failed: 1,
      total: 1,
      failedTaskIds: ["T001"],
    });
    const failedIntake = await harness.service.ingestWebhook({
      deliveryId: "del-056-gate-failed",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload({ merged: true, prNumber: 99 })),
      webhookSecret: SECRET,
    });
    expect(failedIntake.accepted).toBe(true);
    const failedSummaries = await harness.service.resumeIncomplete(
      "runner-056-gatefail",
    );
    expect(failedSummaries[0].status).toBe("gate_failed");
    expect(syncMock).not.toHaveBeenCalled();
  });

  it("FR-003: preserves receipts and delivery when syncPlanFromTrunk throws", async () => {
    const harness = createHarness();
    const syncPlanFromTrunk = vi
      .fn()
      .mockRejectedValueOnce(new Error("non-fatal plan sync error"));
    harness.executor.syncPlanFromTrunk = syncPlanFromTrunk;

    await harness.service.ingestWebhook({
      deliveryId: "del-056-sync-error",
      eventType: "pull_request",
      ...signWebhook(prWebhookPayload({ merged: true })),
      webhookSecret: SECRET,
    });

    const summaries = await harness.service.resumeIncomplete("runner-056-err");
    expect(summaries[0].status).toBe("completed");
    expect(syncPlanFromTrunk).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.vcs.deleteRemoteBranchAtTip).toHaveBeenCalledTimes(1);
  });

  it("discoverPhasesAtCheckout scopes multi-phase feature commits to ship manifests", async () => {
    const repoDir = alphaProject.localRoot!;
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    execFileSync("git", ["checkout", "-q", "-b", "main"], { cwd: repoDir });

    const featureDir = join(repoDir, "specs", "060-scoped");
    const runsDir = join(featureDir, ".gwrk", "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(
      join(featureDir, "plan.md"),
      "# Plan\n\n### Phase 1: One\n\n**Story Points**: 1 SP\n\n### Phase 2: Two\n\n**Story Points**: 2 SP\n\n### Phase 3: Three\n\n**Story Points**: 3 SP\n",
    );
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "chore: initial plan"], {
      cwd: repoDir,
    });

    const adapter = createHarvestExecutionAdapter({ db });
    // Initial commit has no HEAD^1, so it falls back to all plan phases.
    expect(
      await adapter.discoverPhasesAtCheckout(repoDir, "060-scoped"),
    ).toEqual(["phase-01", "phase-02", "phase-03"]);

    // Follow-up commit adding a ship manifest for phase-2 scopes to ["phase-02"].
    writeFileSync(
      join(runsDir, "2026-12-30T19-00-00.000Z_ship_phase-02_claude.json"),
      JSON.stringify({ command: "ship", phase: "phase-2" }),
    );
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "feat: ship phase 2"], {
      cwd: repoDir,
    });
    expect(
      await adapter.discoverPhasesAtCheckout(repoDir, "060-scoped"),
    ).toEqual(["phase-02"]);
  });

  it("discoverPhasesAtCheckout falls back to tasks.json completed transitions and then all phases", async () => {
    const repoDir = alphaProject.localRoot!;
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    execFileSync("git", ["checkout", "-q", "-b", "main"], { cwd: repoDir });

    const featureDir = join(repoDir, "specs", "060-tasks");
    mkdirSync(join(featureDir, ".gwrk"), { recursive: true });
    writeFileSync(
      join(featureDir, "plan.md"),
      "# Plan\n\n### Phase 1: One\n\n**Story Points**: 1 SP\n\n### Phase 2: Two\n\n**Story Points**: 2 SP\n\n### Phase 3: Three\n\n**Story Points**: 3 SP\n",
    );
    writeFileSync(
      join(featureDir, ".gwrk", "tasks.json"),
      JSON.stringify({
        featureId: "060-tasks",
        createdAt: time,
        phases: [
          {
            id: "phase-01",
            title: "One",
            tasks: [{ id: "T001", title: "A", status: "completed" }],
          },
          {
            id: "phase-02",
            title: "Two",
            tasks: [{ id: "T002", title: "B", status: "open" }],
          },
          {
            id: "phase-03",
            title: "Three",
            tasks: [{ id: "T003", title: "C", status: "open" }],
          },
        ],
      }),
    );
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "chore: initial tasks"], {
      cwd: repoDir,
    });

    const adapter = createHarvestExecutionAdapter({ db });

    // Unrelated commit with no ship manifests or task completions falls back to all phases.
    writeFileSync(join(repoDir, "README.md"), "notes\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "docs: readme"], {
      cwd: repoDir,
    });
    expect(
      await adapter.discoverPhasesAtCheckout(repoDir, "060-tasks"),
    ).toEqual(["phase-01", "phase-02", "phase-03"]);

    // Commit transitioning only phase-03 T003 from open to completed scopes to ["phase-03"].
    writeFileSync(
      join(featureDir, ".gwrk", "tasks.json"),
      JSON.stringify({
        featureId: "060-tasks",
        createdAt: time,
        phases: [
          {
            id: "phase-01",
            title: "One",
            tasks: [{ id: "T001", title: "A", status: "completed" }],
          },
          {
            id: "phase-02",
            title: "Two",
            tasks: [{ id: "T002", title: "B", status: "open" }],
          },
          {
            id: "phase-03",
            title: "Three",
            tasks: [{ id: "T003", title: "C", status: "completed" }],
          },
        ],
      }),
    );
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "feat: complete phase 3"], {
      cwd: repoDir,
    });
    expect(
      await adapter.discoverPhasesAtCheckout(repoDir, "060-tasks"),
    ).toEqual(["phase-03"]);
  });
});
