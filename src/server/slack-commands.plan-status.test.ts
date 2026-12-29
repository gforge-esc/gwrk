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
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SYNTHETIC_CHANNEL_ALPHA,
  SYNTHETIC_CHANNEL_BETA,
  SYNTHETIC_PROJECT_ALPHA,
  SYNTHETIC_PROJECT_BETA,
  SYNTHETIC_USER_MAINTAINER,
  SYNTHETIC_USER_OPERATOR,
  SYNTHETIC_USER_VIEWER,
  SYNTHETIC_WORKSPACE_ID,
  createSyntheticVcsPort,
} from "../../tests/helpers/synthetic-slack.js";
import { repositoryGitEnv } from "../adapters/git/process-env.js";
import { resolveProjectId } from "../adapters/git/project-id.js";
import {
  createSqliteOperationsStoreAdapter,
  createSqliteProjectRegistryAdapter,
} from "../adapters/sqlite/index.js";
import { createProjectRoutingService } from "../application/project-routing/index.js";
import { openDatabase } from "../db/index.js";
import { recordRun } from "../db/runs.js";
import { PlanStore } from "../engine/plan-store.js";
import type {
  DurableOperationsStatus,
  HarvestCursor,
  OperationsStorePort,
} from "../ports/operations-port.js";
import type { DispatchQueue } from "./dispatch.js";
import type { GitManager } from "./git-manager.js";
import type { SystemMonitor } from "./monitor.js";
import { type CommandContext, handleSlashCommand } from "./slack-commands.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function initCommittedRepo(dir: string, repoSlug: string): string {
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
  execFileSync(
    "git",
    ["remote", "add", "origin", `https://github.com/${repoSlug}.git`],
    { cwd: root, env },
  );
  writeFileSync(join(root, "README.md"), `# ${repoSlug}\n`);
  execFileSync("git", ["add", "README.md"], { cwd: root, env });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "seed"], {
    cwd: root,
    env,
  });
  return root;
}

function writeFeatureSpec(
  repoRoot: string,
  featureId: string,
  phases: Array<{ number: number; title: string; sp: number }>,
): void {
  const dir = join(repoRoot, "specs", featureId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "spec.md"), `# Spec ${featureId}\n`);
  const content = phases
    .map((p) =>
      p.sp > 0
        ? `### Phase ${p.number}: ${p.title} (${p.sp} SP)`
        : `### Phase ${p.number}: ${p.title}`,
    )
    .join("\n\n");
  writeFileSync(join(dir, "plan.md"), `# Plan ${featureId}\n\n${content}\n`);
}

function buildBaseContext(
  root: string,
  projectId: string,
  routingService: ReturnType<typeof createProjectRoutingService>,
  db: Database.Database,
  operationsStore?: Pick<OperationsStorePort, "getOperationsStatus"> &
    Partial<Pick<OperationsStorePort, "getHarvestCursor">>,
  overrides?: Partial<CommandContext>,
): CommandContext {
  const queue = {
    getQueue: vi.fn().mockReturnValue({
      active: [],
      queued: [],
      throttled: false,
      paused: false,
    }),
    getDispatch: vi.fn(),
    enqueue: vi.fn(),
    pause: vi.fn(),
  } as unknown as DispatchQueue;
  const monitor = {
    getResources: vi.fn().mockReturnValue({
      cpuPercent: 14.2,
      memPercent: 38.7,
      diskFreeGb: 90,
    }),
  } as unknown as SystemMonitor;
  const git = { mergePhaseBack: vi.fn() } as unknown as GitManager;

  return {
    userId: SYNTHETIC_USER_OPERATOR,
    channelId: SYNTHETIC_CHANNEL_ALPHA,
    workspaceId: SYNTHETIC_WORKSPACE_ID,
    projectRoot: root,
    buildServerUrl: "http://localhost:3000",
    queue,
    queueProjectId: projectId,
    monitor,
    git,
    routingService,
    vcs: createSyntheticVcsPort(),
    db,
    operationsStore,
    ...overrides,
  } as CommandContext;
}

function getSectionTexts(
  blocks: Array<{ type: string; text?: { text?: string } }>,
): string[] {
  return blocks
    .filter((b) => b.type === "section" && typeof b.text?.text === "string")
    .map((b) => b.text!.text!);
}

describe("FR-004 / FR-006 / FR-007: Ontology-aligned Slack /gwrk status", () => {
  it("FR-006: resolves verifiedCheckoutRoot for bare status without failing on missing checkout", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-status-checkout-"));
    tempDirs.push(tmp);
    const repo = initCommittedRepo(join(tmp, "deleted-checkout"), "org/alpha");
    const projectId = resolveProjectId(repo);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId,
      legacyProjectIds: [],
      localRoot: repo,
      mirrorPath: null,
    });
    rmSync(repo, { recursive: true, force: true });
    registry.setRoleBinding({
      projectId,
      principalType: "slack_user",
      principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_VIEWER}`,
      role: "viewer",
    });

    const store = new PlanStore(projectId, db);
    store.addFeature({
      id: "010-db-only",
      name: "010-db-only",
      status: "DEFINED",
      sp_total: 2,
    });
    store.addPhase({
      id: "010-db-only/phase-01",
      feature_id: "010-db-only",
      name: "DB Only Phase",
      status: "PLANNED",
      health: "CLEAN",
      sp_estimate: 2,
      seq: 1,
    });

    const routingService = createProjectRoutingService({ registry });
    const ctx = buildBaseContext(
      tmp,
      projectId,
      routingService,
      db,
      undefined,
      { userId: SYNTHETIC_USER_VIEWER },
    );

    try {
      const res = await handleSlashCommand("status", ctx);
      expect(res.response_type).toBe("ephemeral");
      const joined = JSON.stringify(res.blocks);
      expect(joined).not.toContain("The project checkout is unavailable");
      expect(joined).toContain("*System Resources:* CPU 14.2%, MEM 38.7%");
      expect(joined).toContain("010-db-only/phase-01");
    } finally {
      db.close();
    }
  });

  it("FR-004: lazily hydrates empty PlanStore on Slack status and plan reads", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-lazy-"));
    tempDirs.push(tmp);
    const repo = initCommittedRepo(join(tmp, "alpha"), "org/alpha");
    writeFeatureSpec(repo, "056-lazy-slack", [
      { number: 1, title: "Lazy Slack Phase", sp: 3 },
    ]);
    const projectId = resolveProjectId(repo);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId,
      legacyProjectIds: [],
      localRoot: repo,
    });
    registry.setRoleBinding({
      projectId,
      principalType: "slack_user",
      principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_VIEWER}`,
      role: "viewer",
    });
    const routingService = createProjectRoutingService({ registry });
    const ctx = buildBaseContext(
      repo,
      projectId,
      routingService,
      db,
      undefined,
      {
        userId: SYNTHETIC_USER_VIEWER,
      },
    );

    try {
      expect(new PlanStore(projectId, db).isEmpty()).toBe(true);
      const res = await handleSlashCommand("status", ctx);
      expect(res.response_type).toBe("ephemeral");
      expect(JSON.stringify(res.blocks)).toContain("056-lazy-slack/phase-01");
      expect(new PlanStore(projectId, db).isEmpty()).toBe(false);
    } finally {
      db.close();
    }
  });

  it("FR-007: renders ontology-ordered status blocks under 3000 chars", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-status-onto-"));
    tempDirs.push(tmp);
    const repo = initCommittedRepo(join(tmp, "alpha"), "org/alpha");
    writeFeatureSpec(repo, "099-disk-only-drift", [
      { number: 1, title: "Drift Feature", sp: 1 },
    ]);
    const projectId = resolveProjectId(repo);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId,
      legacyProjectIds: [],
      localRoot: repo,
    });
    registry.setRoleBinding({
      projectId,
      principalType: "slack_user",
      principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_VIEWER}`,
      role: "viewer",
    });

    const store = new PlanStore(projectId, db);
    // Seed 60 SHIPPED features — must NOT dump all 60 slugs
    for (let i = 1; i <= 60; i++) {
      const fid = `${String(i).padStart(3, "0")}-shipped-bulk`;
      store.addFeature({
        id: fid,
        name: fid,
        status: "SHIPPED",
        sp_total: 2,
      });
      store.addPhase({
        id: `${fid}/phase-01`,
        feature_id: fid,
        name: `Shipped Phase ${i}`,
        status: "SHIPPED",
        health: "CLEAN",
        sp_estimate: 2,
        seq: 1,
      });
    }
    // Seed 7 ready phases + 1 active phase + 1 status inversion + 1 pending proposal + 1 open PR
    for (let i = 1; i <= 7; i++) {
      const fid = `07${i}-ready-item`;
      store.addFeature({
        id: fid,
        name: fid,
        status: "DEFINED",
        sp_total: 2,
      });
      store.addPhase({
        id: `${fid}/phase-01`,
        feature_id: fid,
        name: `Ready Item ${i}`,
        status: "PLANNED",
        health: "CLEAN",
        sp_estimate: 2,
        seq: 1,
      });
    }
    store.addFeature({
      id: "080-active-item",
      name: "080-active-item",
      status: "IN_PROGRESS",
      sp_total: 6,
    });
    store.addPhase({
      id: "080-active-item/phase-01",
      feature_id: "080-active-item",
      name: "Active Work",
      status: "IN_PROGRESS",
      health: "CLEAN",
      sp_estimate: 3,
      seq: 1,
    });
    store.addPhase({
      id: "080-active-item/phase-02",
      feature_id: "080-active-item",
      name: "Inverted Work",
      status: "SHIPPED",
      health: "CLEAN",
      sp_estimate: 3,
      seq: 2,
    });
    store.addProposal({
      id: "prop-1",
      target_phase_id: "080-active-item/phase-01",
      proposal_type: "STATUS_UPDATE",
      detail: "Promote after review",
      source: "agent",
      status: "PENDING",
    });
    recordRun(
      {
        feature_id: "080-active-item",
        phase_id: "phase-01",
        project_id: projectId,
        command: "ship",
        status: "open",
        pr_number: 404,
        pr_url: "https://github.com/org/alpha/pull/404",
      },
      db,
    );

    const opsStatus: DurableOperationsStatus = {
      projectId,
      queue: {
        queuedCount: 2,
        activeCount: 1,
        oldestQueuedAt: "2026-12-29T09:00:00.000Z",
        staleLeasesReconciled: 0,
      },
      harvest: {
        lastCompletedAt: "2026-12-29T09:40:00.000Z",
        lastMergeCommitSha: "b".repeat(40),
        pendingOperations: 0,
        pendingStages: [],
        unresolvedGateFailures: 2,
        closedUnmergedCount: 0,
        blockedCleanups: 0,
      },
      delivery: {
        pendingCount: 3,
        uncertainCount: 1,
        failedCount: 0,
        telegram: { enabled: false, reason: "disabled_in_pilot" },
      },
      historical: { legacyUnverifiedRuns: 0, legacyUnverifiedDispatches: 0 },
    };
    const cursor: HarvestCursor = {
      projectId,
      lastPolledAt: "2026-12-29T09:45:00.000Z",
      lastTerminalAt: "2026-12-29T09:40:00.000Z",
      lastPrNumber: 400,
      lastError: null,
    };
    const operationsStore = {
      getOperationsStatus: vi.fn(() => opsStatus),
      getHarvestCursor: vi.fn(() => cursor),
    };

    const routingService = createProjectRoutingService({ registry });
    const ctx = buildBaseContext(
      repo,
      projectId,
      routingService,
      db,
      operationsStore,
      { userId: SYNTHETIC_USER_VIEWER },
    );

    try {
      const res = await handleSlashCommand("status", ctx);
      expect(res.response_type).toBe("ephemeral");
      const texts = getSectionTexts(
        res.blocks as Array<{ type: string; text?: { text?: string } }>,
      );
      expect(texts).toHaveLength(4);
      for (const text of texts) {
        expect(text.length).toBeLessThan(3000);
      }

      // 1. System Resources + Project + short SHA
      expect(texts[0]).toMatch(/^\*System Resources:\* CPU 14\.2%, MEM 38\.7%/);
      expect(texts[0]).toContain("alpha");
      expect(texts[0]).toMatch(/[0-9a-f]{7}/);

      // 2. Judgment (PR #404, proposal, gate failures)
      expect(texts[1]).toContain("404");
      expect(texts[1]).toContain("2");

      // 3. Initiatives & Phases (60 shipped rollup, no full dump, top-5 ready cap, inversion)
      expect(texts[2]).toContain("60");
      expect(texts[2]).not.toContain("001-shipped-bulk");
      expect(texts[2]).not.toContain("060-shipped-bulk");
      expect(texts[2]).toContain("080-active-item/phase-01");
      expect(texts[2]).toContain("080-active-item/phase-02");
      const readyMatches = texts[2].match(/07\d-ready-item\/phase-01/g) ?? [];
      expect(readyMatches.length).toBeLessThanOrEqual(5);

      // 4. Agent & Signals
      expect(texts[3]).toContain("2026-12-29T09:40:00.000Z");
      expect(texts[3]).toContain("2026-12-29T09:45:00.000Z");
    } finally {
      db.close();
    }
  });
});

describe("FR-008 / US-005 / TR-008: metadata-only privacy redaction in Slack handlers", () => {
  it("FR-008: redacts identifying fields under metadata-only policy", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-redact-"));
    tempDirs.push(tmp);
    const repo = initCommittedRepo(
      join(tmp, "private-repo"),
      "org/canary-private-repo",
    );
    writeFeatureSpec(repo, "056-canary-secret-feature", [
      { number: 1, title: "Canary Secret Phase One", sp: 3 },
      { number: 2, title: "Canary Secret Phase Two", sp: 0 },
    ]);
    const projectId = resolveProjectId(repo);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId,
      slug: "private-slug",
      repoSlug: "org/canary-private-repo",
      notificationPolicy: "metadata-only",
      legacyProjectIds: [],
      localRoot: repo,
    });
    registry.setRoleBinding({
      projectId,
      principalType: "slack_user",
      principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_OPERATOR}`,
      role: "operator",
    });

    const store = new PlanStore(projectId, db);
    store.initFromSpecs(join(repo, "specs"));
    store.addProposal({
      id: "prop-secret",
      target_phase_id: "056-canary-secret-feature/phase-01",
      proposal_type: "STATUS_UPDATE",
      detail: "CANARY_PROPOSAL_BODY",
      source: "agent",
      status: "PENDING",
    });
    recordRun(
      {
        feature_id: "056-canary-secret-feature",
        phase_id: "phase-01",
        project_id: projectId,
        command: "ship",
        status: "open",
        pr_number: 777,
        pr_url: "https://github.com/org/canary-private-repo/pull/777",
      },
      db,
    );

    const operationsStore = createSqliteOperationsStoreAdapter({ db });
    const routingService = createProjectRoutingService({ registry });
    const ctx = buildBaseContext(
      repo,
      projectId,
      routingService,
      db,
      operationsStore,
      { userId: SYNTHETIC_USER_OPERATOR },
    );

    const canaries = [
      "canary-private-repo",
      "056-canary-secret-feature",
      "Canary Secret Phase One",
      "Canary Secret Phase Two",
      "CANARY_PROPOSAL_BODY",
      "777",
    ];

    try {
      for (const cmd of [
        "status",
        "plan",
        "plan status",
        "plan next",
        "plan waves",
        "plan critical",
        "plan verify",
        "plan sync",
      ]) {
        const res = await handleSlashCommand(cmd, ctx);
        expect(res.response_type).toBe("ephemeral");
        const serialized = JSON.stringify(res.blocks);
        for (const canary of canaries) {
          expect(
            serialized,
            `Command '/gwrk ${cmd}' leaked canary '${canary}'`,
          ).not.toContain(canary);
        }
      }
    } finally {
      db.close();
    }
  });
});

describe("FR-009 / FR-011 / FR-012 / US-006 / US-007 / TR-009: Slack /gwrk plan and help", () => {
  it("FR-009: handles plan status, next, waves, critical, and verify", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-plan-reads-"));
    tempDirs.push(tmp);
    const repo = initCommittedRepo(join(tmp, "alpha"), "org/alpha");
    writeFeatureSpec(repo, "001-wave-base", [
      { number: 1, title: "Base Phase", sp: 3 },
    ]);
    writeFeatureSpec(repo, "002-wave-next", [
      { number: 1, title: "Dependent Phase", sp: 0 },
    ]);
    writeFeatureSpec(repo, "003-disk-only", [
      { number: 1, title: "Untracked On Disk", sp: 2 },
    ]);
    const projectId = resolveProjectId(repo);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId,
      legacyProjectIds: [],
      localRoot: repo,
    });
    registry.setRoleBinding({
      projectId,
      principalType: "slack_user",
      principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_VIEWER}`,
      role: "viewer",
    });
    registry.setRoleBinding({
      projectId,
      principalType: "slack_user",
      principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_MAINTAINER}`,
      role: "maintainer",
    });

    const store = new PlanStore(projectId, db);
    store.addFeature({
      id: "001-wave-base",
      name: "001-wave-base",
      status: "DEFINED",
      sp_total: 3,
    });
    store.addPhase({
      id: "001-wave-base/phase-01",
      feature_id: "001-wave-base",
      name: "Base Phase",
      status: "PLANNED",
      health: "CLEAN",
      sp_estimate: 3,
      seq: 1,
    });
    store.addFeature({
      id: "002-wave-next",
      name: "002-wave-next",
      status: "DEFINED",
      sp_total: 0,
    });
    store.addPhase({
      id: "002-wave-next/phase-01",
      feature_id: "002-wave-next",
      name: "Dependent Phase",
      status: "PLANNED",
      health: "CLEAN",
      sp_estimate: 0,
      seq: 1,
    });
    store.addEdge({
      from_id: "001-wave-base/phase-01",
      to_id: "002-wave-next/phase-01",
      edge_type: "BLOCKS",
    });

    const routingService = createProjectRoutingService({ registry });
    const viewerCtx = buildBaseContext(
      repo,
      projectId,
      routingService,
      db,
      undefined,
      { userId: SYNTHETIC_USER_VIEWER },
    );
    const maintainerCtx = buildBaseContext(
      repo,
      projectId,
      routingService,
      db,
      undefined,
      { userId: SYNTHETIC_USER_MAINTAINER },
    );

    try {
      // Bare /gwrk plan defaults to status
      const barePlan = await handleSlashCommand("plan", viewerCtx);
      expect(barePlan.response_type).toBe("ephemeral");
      expect(JSON.stringify(barePlan.blocks)).toMatch(/DEFINED|Build Plan/i);

      const nextRes = await handleSlashCommand("plan next", viewerCtx);
      expect(JSON.stringify(nextRes.blocks)).toContain(
        "001-wave-base/phase-01",
      );
      expect(JSON.stringify(nextRes.blocks)).not.toContain(
        "002-wave-next/phase-01",
      );

      const wavesRes = await handleSlashCommand("plan waves", viewerCtx);
      const wavesText = JSON.stringify(wavesRes.blocks);
      expect(wavesText).toMatch(/Wave 1/i);
      expect(wavesText).toMatch(/Wave 2/i);
      expect(wavesText).toContain("001-wave-base/phase-01");
      expect(wavesText).toContain("002-wave-next/phase-01");

      const criticalRes = await handleSlashCommand("plan critical", viewerCtx);
      const criticalText = JSON.stringify(criticalRes.blocks);
      expect(criticalText).toContain("001-wave-base/phase-01");
      expect(criticalText).toContain("002-wave-next/phase-01");
      expect(criticalText).toMatch(/no SP estimate/i);

      const verifyRes = await handleSlashCommand("plan verify", viewerCtx);
      const verifyText = JSON.stringify(verifyRes.blocks);
      expect(verifyText).toContain("003-disk-only");
      expect(verifyText).toContain("MISSING_FROM_GRAPH");

      // Unknown subcommand (authorized for maintainer) returns usage warning
      const unknownRes = await handleSlashCommand("plan bogus", maintainerCtx);
      expect(JSON.stringify(unknownRes.blocks)).toContain("sync");
      expect(JSON.stringify(unknownRes.blocks)).toContain("verify");

      // Dependency cycle handled cleanly without unhandled throw
      store.addEdge({
        from_id: "002-wave-next/phase-01",
        to_id: "001-wave-base/phase-01",
        edge_type: "BLOCKS",
      });
      const cycleWaves = await handleSlashCommand("plan waves", viewerCtx);
      expect(JSON.stringify(cycleWaves.blocks)).toMatch(/cycle/i);
      const cycleCritical = await handleSlashCommand(
        "plan critical",
        viewerCtx,
      );
      expect(JSON.stringify(cycleCritical.blocks)).toMatch(/cycle/i);
    } finally {
      db.close();
    }
  });

  it("FR-011: enforces operate role and reports sync counts", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-plan-sync-"));
    tempDirs.push(tmp);
    const repo = initCommittedRepo(join(tmp, "alpha"), "org/alpha");
    writeFeatureSpec(repo, "056-synced-via-slack", [
      { number: 1, title: "Synced Phase", sp: 3 },
    ]);
    const projectId = resolveProjectId(repo);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId,
      legacyProjectIds: [],
      localRoot: repo,
    });
    registry.setRoleBinding({
      projectId,
      principalType: "slack_user",
      principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_VIEWER}`,
      role: "viewer",
    });
    registry.setRoleBinding({
      projectId,
      principalType: "slack_user",
      principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_OPERATOR}`,
      role: "operator",
    });

    const routingService = createProjectRoutingService({ registry });
    const viewerCtx = buildBaseContext(
      repo,
      projectId,
      routingService,
      db,
      undefined,
      { userId: SYNTHETIC_USER_VIEWER },
    );
    const operatorCtx = buildBaseContext(
      repo,
      projectId,
      routingService,
      db,
      undefined,
      { userId: SYNTHETIC_USER_OPERATOR },
    );

    try {
      // Viewer denied before touching PlanStore
      const denied = await handleSlashCommand("plan sync", viewerCtx);
      expect(denied.response_type).toBe("ephemeral");
      expect(JSON.stringify(denied.blocks)).toContain(
        "A higher project role is required.",
      );
      expect(new PlanStore(projectId, db).isEmpty()).toBe(true);

      // Operator succeeds and reports counts
      const ok = await handleSlashCommand("plan sync", operatorCtx);
      expect(ok.response_type).toBe("ephemeral");
      const text = JSON.stringify(ok.blocks);
      expect(text).toContain("056-synced-via-slack");
      expect(text).toMatch(/added|synced/i);
      expect(new PlanStore(projectId, db).isEmpty()).toBe(false);
    } finally {
      db.close();
    }
  });

  it("FR-012: documents /gwrk plan in help text", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-help-"));
    tempDirs.push(tmp);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    const routingService = createProjectRoutingService({ registry });
    const ctx = buildBaseContext(tmp, "proj-help", routingService, db);
    try {
      const res = await handleSlashCommand("help", ctx);
      expect(res.response_type).toBe("ephemeral");
      const helpText = JSON.stringify(res.blocks);
      expect(helpText).toContain("/gwrk plan");
      expect(helpText).toContain("sync");
    } finally {
      db.close();
    }
  });

  it("FR-013: isolates PlanStore data across projects", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-iso-"));
    tempDirs.push(tmp);
    const alphaRepo = initCommittedRepo(join(tmp, "alpha"), "org/alpha");
    const betaRepo = initCommittedRepo(join(tmp, "beta"), "org/beta");
    const alphaId = resolveProjectId(alphaRepo);
    const betaId = resolveProjectId(betaRepo);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId: alphaId,
      legacyProjectIds: [],
      localRoot: alphaRepo,
    });
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_BETA,
      projectId: betaId,
      legacyProjectIds: [],
      localRoot: betaRepo,
      slack: {
        workspaceId: SYNTHETIC_WORKSPACE_ID,
        channelId: SYNTHETIC_CHANNEL_BETA,
        sharedChannel: false,
      },
    });
    registry.setRoleBinding({
      projectId: alphaId,
      principalType: "slack_user",
      principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_VIEWER}`,
      role: "viewer",
    });

    const storeA = new PlanStore(alphaId, db);
    storeA.addFeature({
      id: "001-shared",
      name: "001-shared",
      status: "DEFINED",
      sp_total: 2,
    });
    storeA.addPhase({
      id: "001-shared/phase-01",
      feature_id: "001-shared",
      name: "Alpha Isolated Phase",
      status: "PLANNED",
      health: "CLEAN",
      sp_estimate: 2,
      seq: 1,
    });

    const storeB = new PlanStore(betaId, db);
    storeB.addFeature({
      id: "001-shared",
      name: "001-shared",
      status: "IN_PROGRESS",
      sp_total: 8,
    });
    storeB.addPhase({
      id: "001-shared/phase-01",
      feature_id: "001-shared",
      name: "Beta Private Phase",
      status: "IN_PROGRESS",
      health: "CLEAN",
      sp_estimate: 8,
      seq: 1,
    });
    recordRun(
      {
        feature_id: "001-shared",
        phase_id: "phase-01",
        project_id: betaId,
        command: "ship",
        status: "open",
        pr_number: 909,
        pr_url: "https://github.com/org/beta/pull/909",
      },
      db,
    );

    const routingService = createProjectRoutingService({ registry });
    const alphaCtx = buildBaseContext(
      alphaRepo,
      alphaId,
      routingService,
      db,
      undefined,
      {
        userId: SYNTHETIC_USER_VIEWER,
        channelId: SYNTHETIC_CHANNEL_ALPHA,
      },
    );

    try {
      for (const cmd of ["status", "plan", "plan next"]) {
        const res = await handleSlashCommand(cmd, alphaCtx);
        const serialized = JSON.stringify(res.blocks);
        if (cmd === "plan") {
          expect(serialized).toContain("DEFINED 1");
          expect(serialized).toContain("IN_PROGRESS 0");
        } else {
          expect(serialized).toContain("001-shared/phase-01");
        }
        expect(serialized).not.toContain("Beta Private Phase");
        expect(serialized).not.toContain("909");
      }
    } finally {
      db.close();
    }
  });
});
