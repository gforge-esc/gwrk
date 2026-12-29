/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveProjectId } from "../../adapters/git/index.js";
import { createGitHubHarvestAdapter } from "../../adapters/github/index.js";
import {
  createSqliteOperationsStoreAdapter,
  createSqliteProjectRegistryAdapter,
} from "../../adapters/sqlite/index.js";
import { openDatabase } from "../../db/index.js";
import type { EnrolledProject } from "../../domain/project-registry.js";
import type { NotificationPort } from "../../ports/notification-port.js";
import type {
  GitHubHarvestPort,
  HarvestExecutionPort,
} from "../../ports/operations-port.js";
import type { VcsHarvestExtensions, VcsPort } from "../../ports/vcs-port.js";
import { createOutboxDeliveryService } from "../delivery/outbox.js";
import { createDurableHarvestService } from "./index.js";

const SECRET = "harvest-plan-sync-secret";
const MERGE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);

let root: string;
let db: ReturnType<typeof openDatabase>;
let alphaProject: EnrolledProject;
const nowIso = "2026-12-29T10:00:00.000Z";

function signPayload(payload: unknown) {
  const rawBody = Buffer.from(JSON.stringify(payload), "utf8");
  const signatureHeader = `sha256=${createHmac("sha256", SECRET).update(rawBody).digest("hex")}`;
  return { rawBody, signatureHeader, parsedPayload: payload };
}

function makePrPayload(merged: boolean) {
  return {
    action: "closed",
    repository: { full_name: "acme/alpha" },
    pull_request: {
      number: 56,
      html_url: "https://github.com/acme/alpha/pull/56",
      state: "closed",
      merged,
      merge_commit_sha: merged ? MERGE_SHA : null,
      merged_at: merged ? "2026-12-29T10:01:00.000Z" : null,
      closed_at: "2026-12-29T10:01:00.000Z",
      base: { ref: "main", repo: { full_name: "acme/alpha" } },
      head: {
        ref: "feat/056-plan-sync-phase-01",
        sha: HEAD_SHA,
        repo: { full_name: "acme/alpha" },
      },
    },
  };
}

function createTestHarness() {
  let idSeq = 0;
  const verifier = createGitHubHarvestAdapter();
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
      remoteOriginUrl: "https://github.com/acme/alpha.git",
      gitCommonDir: `${cwd}/.git`,
    })),
  };

  const github: GitHubHarvestPort = {
    verifyWebhookSignature: (raw, sig, secret) =>
      verifier.verifyWebhookSignature(raw, sig, secret),
    listTerminalPullRequests: vi.fn().mockResolvedValue([]),
    getPullRequest: vi.fn().mockResolvedValue(null),
  };

  const syncPlanFromTrunk = vi.fn().mockResolvedValue(undefined);
  const executor: HarvestExecutionPort & {
    syncPlanFromTrunk: typeof syncPlanFromTrunk;
  } = {
    discoverPhasesAtCheckout: vi.fn().mockResolvedValue(["phase-01"]),
    verifyGatesAtCheckout: vi.fn().mockResolvedValue({
      passed: 1,
      failed: 0,
      total: 1,
      failedTaskIds: [],
    }),
    recordLearningAtCheckout: vi.fn().mockResolvedValue({
      linkedRunId: null,
      forecastMissing: false,
      pointCompression: 2.0,
      summaryText: "Shipped",
    }),
    syncPlanFromTrunk,
  };

  const notify = vi.fn<NotificationPort["notify"]>().mockResolvedValue({
    delivered: true,
    channelId: "C1",
    messageTs: "1700000001.000100",
  });

  const store = createSqliteOperationsStoreAdapter({ db });
  const registry = createSqliteProjectRegistryAdapter({ db });
  const clock = { nowIso: () => nowIso, nowMs: () => Date.parse(nowIso) };
  const newId = () => `harv-sync-${++idSeq}`;
  const outbox = createOutboxDeliveryService({
    store,
    registry,
    notifier: { notify },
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
  });

  return { service, executor, syncPlanFromTrunk, notify, vcs };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gwrk-harvest-plan-sync-"));
  db = openDatabase({ dbPath: join(root, "ledger.sqlite") });
  const repoDir = join(root, "alpha");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync(
    "git",
    ["remote", "add", "origin", "https://github.com/acme/alpha.git"],
    { cwd: repoDir },
  );
  alphaProject = {
    projectId: resolveProjectId(repoDir),
    slug: "alpha",
    name: "Alpha",
    repoSlug: "acme/alpha",
    trunkBranch: "main",
    localRoot: repoDir,
    mirrorPath: null,
    runnerPolicy: { allowedKinds: ["local"] },
    slack: { workspaceId: "W1", channelId: "C1", sharedChannel: false },
    legacyProjectIds: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const registry = createSqliteProjectRegistryAdapter({ db });
  registry.enrollProject(alphaProject);
});

afterEach(() => {
  if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("FR-003 / US-002 / TR-003: Post-harvest PlanStore sync via HarvestExecutionPort", () => {
  it("FR-003: syncs PlanStore after successful merged harvest", async () => {
    const harness = createTestHarness();
    const intake = await harness.service.ingestWebhook({
      deliveryId: "del-merged-sync",
      eventType: "pull_request",
      ...signPayload(makePrPayload(true)),
      webhookSecret: SECRET,
    });
    expect(intake.accepted).toBe(true);

    const summaries = await harness.service.resumeIncomplete("runner-1");
    expect(summaries).toHaveLength(1);
    expect(summaries[0].status).toBe("completed");
    expect(harness.syncPlanFromTrunk).toHaveBeenCalledWith({
      projectRoot: alphaProject.localRoot,
      projectId: alphaProject.projectId,
      trunkBranch: alphaProject.trunkBranch,
    });
  });

  it("FR-003: skips syncPlanFromTrunk for closed_unmerged and gate_failed operations", async () => {
    const harness = createTestHarness();
    const closedIntake = await harness.service.ingestWebhook({
      deliveryId: "del-closed-nosync",
      eventType: "pull_request",
      ...signPayload(makePrPayload(false)),
      webhookSecret: SECRET,
    });
    expect(closedIntake.accepted).toBe(true);
    const closedSummaries = await harness.service.resumeIncomplete("r-1");
    expect(closedSummaries[0].status).toBe("closed_unmerged");
    expect(harness.syncPlanFromTrunk).not.toHaveBeenCalled();

    vi.mocked(harness.executor.verifyGatesAtCheckout).mockResolvedValueOnce({
      passed: 0,
      failed: 1,
      total: 1,
      failedTaskIds: ["T001"],
    });
    const gateFailPayload = makePrPayload(true);
    gateFailPayload.pull_request.number = 57;
    gateFailPayload.pull_request.html_url =
      "https://github.com/acme/alpha/pull/57";
    const failedIntake = await harness.service.ingestWebhook({
      deliveryId: "del-gatefail-nosync",
      eventType: "pull_request",
      ...signPayload(gateFailPayload),
      webhookSecret: SECRET,
    });
    expect(failedIntake.accepted).toBe(true);
    const failedSummaries = await harness.service.resumeIncomplete("r-2");
    expect(failedSummaries[0].status).toBe("gate_failed");
    expect(harness.syncPlanFromTrunk).not.toHaveBeenCalled();
  });

  it("FR-003: keeps harvest receipts, Slack delivery, and branch cleanup intact when syncPlanFromTrunk throws", async () => {
    const harness = createTestHarness();
    harness.syncPlanFromTrunk.mockRejectedValueOnce(
      new Error("transient plan sync failure"),
    );
    await harness.service.ingestWebhook({
      deliveryId: "del-sync-throws",
      eventType: "pull_request",
      ...signPayload(makePrPayload(true)),
      webhookSecret: SECRET,
    });

    const summaries = await harness.service.resumeIncomplete("runner-1");
    expect(summaries[0].status).toBe("completed");
    expect(harness.syncPlanFromTrunk).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.vcs.deleteRemoteBranchAtTip).toHaveBeenCalledTimes(1);
  });
});
