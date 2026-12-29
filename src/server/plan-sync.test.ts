/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { repositoryGitEnv } from "../adapters/git/process-env.js";
import { openDatabase } from "../db/index.js";
import { PlanStore } from "../engine/plan-store.js";

interface PlanSyncModule {
  hydratePlanStoreIfEmpty: (
    projectId: string,
    verifiedCheckoutRoot?: string,
    db?: Database.Database,
  ) => PlanStore;
  syncPlanStoreFromCheckout: (
    projectId: string,
    verifiedCheckoutRoot: string,
    db?: Database.Database,
  ) => {
    added: string[];
    skipped: string[];
    phasesInserted: number;
    pruned: string[];
    reconciled: string[];
  } | null;
  readShortTrunkSha: (
    verifiedCheckoutRoot?: string,
    env?: NodeJS.ProcessEnv,
  ) => string | undefined;
  collectProjectPlanSummary: (
    projectId: string,
    verifiedCheckoutRoot?: string,
    db?: Database.Database,
  ) => Promise<
    | {
        lifecycleCounts: {
          SHIPPED: number;
          IN_PROGRESS: number;
          DEFINED: number;
          SPECIFIED: number;
          PLANNED: number;
          CLOSED: number;
          total: number;
        };
        activePhases: Array<{
          id: string;
          featureId: string;
          name: string;
          spEstimate: number;
        }>;
        readyQueue: Array<{
          id: string;
          featureId: string;
          name: string;
          spEstimate: number;
        }>;
        statusInversions: Array<{ phaseId: string; blockedBy: string[] }>;
        pendingProposalCount: number;
        driftCount: number | null;
      }
    | undefined
  >;
}

const loadPlanSync = (): Promise<PlanSyncModule> => {
  const specifier = "./plan-sync.js";
  return import(specifier) as Promise<PlanSyncModule>;
};

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeFeatureSpec(
  checkoutRoot: string,
  featureId: string,
  phases: Array<{ number: number; title: string; sp: number }>,
): void {
  const dir = join(checkoutRoot, "specs", featureId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "spec.md"), `# Spec ${featureId}\n`);
  const phaseLines = phases
    .map((p) => `### Phase ${p.number}: ${p.title} (${p.sp} SP)`)
    .join("\n\n");
  writeFileSync(join(dir, "plan.md"), `# Plan ${featureId}\n\n${phaseLines}\n`);
}

function initCommittedRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const root = realpathSync(dir);
  const env = {
    ...repositoryGitEnv(root),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test Author",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test Author",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_TERMINAL_PROMPT: "0",
  };
  execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
    cwd: root,
    env,
  });
  writeFileSync(join(root, "README.md"), "# fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: root, env });
  execFileSync(
    "git",
    ["-c", "commit.gpgsign=false", "commit", "-qm", "initial"],
    { cwd: root, env },
  );
  return root;
}

describe.skip("FR-004 / FR-005 / FR-013: Shared server plan sync helper", () => {
  it("FR-004: lazily hydrates empty PlanStore once and does not overwrite populated rows", async () => {
    const { hydratePlanStoreIfEmpty } = await loadPlanSync();
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-plan-sync-"));
    tempDirs.push(tmp);
    const repo = initCommittedRepo(join(tmp, "repo"));
    writeFeatureSpec(repo, "001-hydrated", [
      { number: 1, title: "Core", sp: 3 },
    ]);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    try {
      const store = hydratePlanStoreIfEmpty("proj-a", repo, db);
      expect(store.isEmpty()).toBe(false);
      expect(store.getPlanStatus().features.map((f) => f.id)).toEqual([
        "001-hydrated",
      ]);

      // Add a second feature on disk; lazy read MUST NOT re-run initFromSpecs on populated store
      writeFeatureSpec(repo, "002-later", [
        { number: 1, title: "Later", sp: 2 },
      ]);
      const secondRead = hydratePlanStoreIfEmpty("proj-a", repo, db);
      expect(secondRead.getPlanStatus().features.map((f) => f.id)).toEqual([
        "001-hydrated",
      ]);

      // Missing checkout degrades cleanly
      const empty = hydratePlanStoreIfEmpty("proj-missing", undefined, db);
      expect(empty.isEmpty()).toBe(true);
    } finally {
      db.close();
    }
  });

  it("syncPlanStoreFromCheckout returns counts when specs exists and null when absent", async () => {
    const { syncPlanStoreFromCheckout } = await loadPlanSync();
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-plan-sync-explicit-"));
    tempDirs.push(tmp);
    const repoWithSpecs = initCommittedRepo(join(tmp, "with-specs"));
    const repoWithoutSpecs = initCommittedRepo(join(tmp, "no-specs"));
    writeFeatureSpec(repoWithSpecs, "001-explicit", [
      { number: 1, title: "Phase One", sp: 2 },
      { number: 2, title: "Phase Two", sp: 3 },
    ]);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    try {
      expect(syncPlanStoreFromCheckout("proj-none", repoWithoutSpecs, db)).toBe(
        null,
      );
      const sync = syncPlanStoreFromCheckout("proj-a", repoWithSpecs, db);
      expect(sync).not.toBeNull();
      expect(sync?.added).toEqual(["001-explicit"]);
      expect(sync?.phasesInserted).toBe(2);
    } finally {
      db.close();
    }
  });

  it("readShortTrunkSha returns 7-char SHA for git repos and undefined otherwise", async () => {
    const { readShortTrunkSha } = await loadPlanSync();
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-sha-"));
    tempDirs.push(tmp);
    const repo = initCommittedRepo(join(tmp, "repo"));
    const nonGit = join(tmp, "plain");
    mkdirSync(nonGit, { recursive: true });

    const sha = readShortTrunkSha(repo);
    expect(sha).toMatch(/^[0-9a-f]{7}$/);
    expect(readShortTrunkSha(nonGit)).toBeUndefined();
    expect(readShortTrunkSha(undefined)).toBeUndefined();
  });

  it("FR-005 / FR-013: collects project-scoped summary with drift, proposals, inversions, and cycle safety", async () => {
    const { collectProjectPlanSummary } = await loadPlanSync();
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-plan-summary-"));
    tempDirs.push(tmp);
    const repo = initCommittedRepo(join(tmp, "repo"));
    writeFeatureSpec(repo, "001-shared", [
      { number: 1, title: "Disk Alpha", sp: 2 },
    ]);
    writeFeatureSpec(repo, "002-disk-only", [
      { number: 1, title: "Missing From Graph", sp: 1 },
    ]);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    try {
      const storeA = new PlanStore("proj-a", db);
      storeA.addFeature({
        id: "001-shared",
        name: "001-shared",
        status: "IN_PROGRESS",
        sp_total: 5,
      });
      storeA.addPhase({
        id: "001-shared/phase-01",
        feature_id: "001-shared",
        name: "Alpha Active",
        status: "IN_PROGRESS",
        health: "CLEAN",
        sp_estimate: 2,
        seq: 1,
      });
      storeA.addPhase({
        id: "001-shared/phase-02",
        feature_id: "001-shared",
        name: "Alpha Inverted",
        status: "SHIPPED",
        health: "CLEAN",
        sp_estimate: 3,
        seq: 2,
      });
      storeA.addProposal({
        id: "prop-pending",
        target_phase_id: "001-shared/phase-01",
        proposal_type: "STATUS_UPDATE",
        detail: "Promote",
        source: "agent",
        status: "PENDING",
      });
      storeA.addProposal({
        id: "prop-approved",
        target_phase_id: "001-shared/phase-01",
        proposal_type: "STATUS_UPDATE",
        detail: "Done",
        source: "human",
        status: "APPROVED",
      });

      const storeB = new PlanStore("proj-b", db);
      storeB.addFeature({
        id: "001-shared",
        name: "001-shared",
        status: "SHIPPED",
        sp_total: 9,
      });
      storeB.addPhase({
        id: "001-shared/phase-01",
        feature_id: "001-shared",
        name: "Beta Shipped",
        status: "SHIPPED",
        health: "CLEAN",
        sp_estimate: 9,
        seq: 1,
      });

      const summaryA = await collectProjectPlanSummary("proj-a", repo, db);
      expect(summaryA).toBeDefined();
      expect(summaryA?.lifecycleCounts.IN_PROGRESS).toBe(1);
      expect(summaryA?.lifecycleCounts.SHIPPED).toBe(0);
      expect(summaryA?.activePhases.map((p) => p.name)).toEqual([
        "Alpha Active",
      ]);
      expect(summaryA?.statusInversions).toEqual([
        {
          phaseId: "001-shared/phase-02",
          blockedBy: ["001-shared/phase-01"],
        },
      ]);
      expect(summaryA?.pendingProposalCount).toBe(1);
      expect(summaryA?.driftCount).toBeGreaterThanOrEqual(1);

      // Dependency cycle yields empty readyQueue rather than throwing
      storeA.addEdge({
        from_id: "001-shared/phase-02",
        to_id: "001-shared/phase-01",
        edge_type: "BLOCKS",
      });
      const cyclicSummary = await collectProjectPlanSummary(
        "proj-a",
        undefined,
        db,
      );
      expect(cyclicSummary?.readyQueue).toEqual([]);
      expect(cyclicSummary?.driftCount).toBeNull();
    } finally {
      db.close();
    }
  });
});
