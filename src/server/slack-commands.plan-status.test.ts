/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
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

vi.mock("../utils/git.js", async () => {
  const actual =
    await vi.importActual<typeof import("../utils/git.js")>("../utils/git.js");
  return {
    ...actual,
    syncTrunkForHarvestAsync: vi.fn().mockResolvedValue({
      status: "already_current",
      commit: "0000000000000000000000000000000000000000",
      syncedAt: "2026-12-31T19:00:00.000Z",
    }),
  };
});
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

type CommandContextWithPortal = CommandContext & {
  portalOrigin?: string;
};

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
  overrides?: Partial<CommandContextWithPortal>,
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

describe("FR-004 / US-003 / TR-004: Slack /gwrk plan features and /gwrk help", () => {
  it("FR-004: serves /gwrk plan features defaulting to open stages with catalog deep link", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-plan-features-"));
    tempDirs.push(tmp);
    const repo = initCommittedRepo(join(tmp, "alpha"), "org/alpha");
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
    const seeded: Array<{ id: string; status: string; sp: number }> = [
      { id: "001-shipped-one", status: "SHIPPED", sp: 3 },
      { id: "002-shipped-two", status: "SHIPPED", sp: 5 },
      { id: "006-planned-c", status: "PLANNED", sp: 2 },
      { id: "007-planned-b", status: "PLANNED", sp: 2 },
      { id: "008-planned-a", status: "PLANNED", sp: 2 },
      { id: "009-specified-c", status: "SPECIFIED", sp: 3 },
      { id: "011-specified-b", status: "SPECIFIED", sp: 3 },
      { id: "012-specified-a", status: "SPECIFIED", sp: 3 },
      { id: "013-defined-d", status: "DEFINED", sp: 4 },
      { id: "014-defined-c", status: "DEFINED", sp: 4 },
      { id: "015-defined-b", status: "DEFINED", sp: 4 },
      { id: "018-defined-a", status: "DEFINED", sp: 4 },
      { id: "010-in-progress-low", status: "IN_PROGRESS", sp: 6 },
      { id: "020-in-progress-high", status: "IN_PROGRESS", sp: 8 },
    ];
    for (const item of seeded) {
      store.addFeature({
        id: item.id,
        name: item.id,
        status: item.status,
        sp_total: item.sp,
      });
      store.addPhase({
        id: `${item.id}/phase-01`,
        feature_id: item.id,
        name: `Phase for ${item.id}`,
        status: item.status === "SHIPPED" ? "SHIPPED" : "PLANNED",
        health: "CLEAN",
        sp_estimate: item.sp,
        seq: 1,
      });
    }

    const routingService = createProjectRoutingService({ registry });
    const viewerCtx = buildBaseContext(
      repo,
      projectId,
      routingService,
      db,
      undefined,
      {
        userId: SYNTHETIC_USER_VIEWER,
        portalOrigin: "https://gwrk.gforge.ai",
      },
    );
    const maintainerCtx = buildBaseContext(
      repo,
      projectId,
      routingService,
      db,
      undefined,
      {
        userId: SYNTHETIC_USER_MAINTAINER,
        portalOrigin: "https://gwrk.gforge.ai",
      },
    );

    try {
      // Viewer is authorized (read access) for /gwrk plan features (defaults to open)
      const openRes = await handleSlashCommand("plan features", viewerCtx);
      expect(openRes.response_type).toBe("ephemeral");
      const openTexts = getSectionTexts(
        openRes.blocks as Array<{ type: string; text?: { text?: string } }>,
      );
      expect(openTexts.length).toBeGreaterThanOrEqual(1);
      for (const t of openTexts) {
        expect(t.length).toBeLessThan(3000);
      }
      const openJoined = openTexts.join("\n");
      expect(openJoined).toContain("020-in-progress-high");
      expect(openJoined).toContain("010-in-progress-low");
      expect(openJoined).toContain("018-defined-a");
      expect(openJoined).toContain("012-specified-a");
      expect(openJoined).toContain("008-planned-a");
      expect(openJoined.indexOf("020-in-progress-high")).toBeLessThan(
        openJoined.indexOf("010-in-progress-low"),
      );
      expect(openJoined.indexOf("010-in-progress-low")).toBeLessThan(
        openJoined.indexOf("018-defined-a"),
      );
      expect(openJoined.indexOf("018-defined-a")).toBeLessThan(
        openJoined.indexOf("012-specified-a"),
      );
      // Excludes SHIPPED and enforces 10-row cap with remainder
      expect(openJoined).not.toContain("001-shipped-one");
      expect(openJoined).not.toContain("002-shipped-two");
      expect(openJoined).not.toContain("007-planned-b");
      expect(openJoined).not.toContain("006-planned-c");
      expect(openJoined).toMatch(/and 2 more/i);
      expect(openJoined).toContain(
        "https://gwrk.gforge.ai/?project=alpha&view=initiatives&stage=open",
      );

      // Explicit stage=all includes stage=all catalog link and caps at 10 rows
      const allRes = await handleSlashCommand("plan features all", viewerCtx);
      expect(allRes.response_type).toBe("ephemeral");
      const allJoined = getSectionTexts(
        allRes.blocks as Array<{ type: string; text?: { text?: string } }>,
      ).join("\n");
      expect(allJoined).toMatch(/and 4 more/i);
      expect(allJoined).toContain(
        "https://gwrk.gforge.ai/?project=alpha&view=initiatives&stage=all",
      );

      // Invalid stage returns ephemeral warning listing open and all
      const badStage = await handleSlashCommand(
        "plan features bogus",
        viewerCtx,
      );
      expect(badStage.response_type).toBe("ephemeral");
      const badStageText = JSON.stringify(badStage.blocks);
      expect(badStageText).toContain("open");
      expect(badStageText).toContain("all");

      // /gwrk help and unknown /gwrk plan subcommand include features
      const helpRes = await handleSlashCommand("help", viewerCtx);
      const helpText = JSON.stringify(helpRes.blocks);
      expect(helpText).toContain("/gwrk plan");
      expect(helpText).toContain("features");

      const unknownSub = await handleSlashCommand("plan bogus", maintainerCtx);
      expect(JSON.stringify(unknownSub.blocks)).toContain("features");
    } finally {
      db.close();
    }
  });

  it("FR-004: lazily hydrates empty PlanStore, handles empty specs, zero open features, and metadata-only redaction", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-plan-features-edge-"));
    tempDirs.push(tmp);
    const lazyRepo = initCommittedRepo(join(tmp, "lazy"), "org/lazy");
    writeFeatureSpec(lazyRepo, "058-lazy-feature", [
      { number: 1, title: "Lazy Catalog Phase", sp: 3 },
    ]);
    const emptyRepo = initCommittedRepo(join(tmp, "empty"), "org/empty");
    const privateRepo = initCommittedRepo(
      join(tmp, "private"),
      "org/canary-private-repo",
    );
    const lazyId = resolveProjectId(lazyRepo);
    const emptyId = resolveProjectId(emptyRepo);
    const privateId = resolveProjectId(privateRepo);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });

    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId: lazyId,
      slug: "lazy-proj",
      repoSlug: "org/lazy",
      legacyProjectIds: [],
      localRoot: lazyRepo,
      slack: {
        workspaceId: SYNTHETIC_WORKSPACE_ID,
        channelId: "C_LAZY",
        sharedChannel: false,
      },
    });
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId: emptyId,
      slug: "empty-proj",
      repoSlug: "org/empty",
      legacyProjectIds: [],
      localRoot: emptyRepo,
      slack: {
        workspaceId: SYNTHETIC_WORKSPACE_ID,
        channelId: "C_EMPTY",
        sharedChannel: false,
      },
    });
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId: privateId,
      slug: "private-slug",
      repoSlug: "org/canary-private-repo",
      notificationPolicy: "metadata-only",
      legacyProjectIds: [],
      localRoot: privateRepo,
      slack: {
        workspaceId: SYNTHETIC_WORKSPACE_ID,
        channelId: "C_PRIVATE",
        sharedChannel: false,
      },
    });
    for (const pid of [lazyId, emptyId, privateId]) {
      registry.setRoleBinding({
        projectId: pid,
        principalType: "slack_user",
        principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_VIEWER}`,
        role: "viewer",
      });
    }

    const privateStore = new PlanStore(privateId, db);
    privateStore.addFeature({
      id: "058-canary-secret-feature",
      name: "Canary Secret Feature Title",
      status: "IN_PROGRESS",
      sp_total: 8,
    });
    privateStore.addPhase({
      id: "058-canary-secret-feature/phase-01",
      feature_id: "058-canary-secret-feature",
      name: "Canary Secret Phase",
      status: "IN_PROGRESS",
      health: "CLEAN",
      sp_estimate: 8,
      seq: 1,
    });

    const routingService = createProjectRoutingService({ registry });
    const lazyCtx = buildBaseContext(
      lazyRepo,
      lazyId,
      routingService,
      db,
      undefined,
      {
        userId: SYNTHETIC_USER_VIEWER,
        channelId: "C_LAZY",
        portalOrigin: "https://gwrk.gforge.ai",
      },
    );
    const emptyCtx = buildBaseContext(
      emptyRepo,
      emptyId,
      routingService,
      db,
      undefined,
      {
        userId: SYNTHETIC_USER_VIEWER,
        channelId: "C_EMPTY",
        portalOrigin: "https://gwrk.gforge.ai",
      },
    );
    const privateCtx = buildBaseContext(
      privateRepo,
      privateId,
      routingService,
      db,
      undefined,
      {
        userId: SYNTHETIC_USER_VIEWER,
        channelId: "C_PRIVATE",
        portalOrigin: "https://gwrk.gforge.ai",
      },
    );

    try {
      // 1. Lazy hydration from specs/
      expect(new PlanStore(lazyId, db).isEmpty()).toBe(true);
      const lazyRes = await handleSlashCommand("plan features", lazyCtx);
      expect(lazyRes.response_type).toBe("ephemeral");
      const lazyText = JSON.stringify(lazyRes.blocks);
      expect(lazyText).toContain("058-lazy-feature");
      expect(lazyText).toContain(
        "https://gwrk.gforge.ai/?project=lazy-proj&view=initiatives&stage=open",
      );
      expect(new PlanStore(lazyId, db).isEmpty()).toBe(false);

      // 2. Empty PlanStore with no specs/ returns sync guidance
      const emptyRes = await handleSlashCommand("plan features", emptyCtx);
      expect(emptyRes.response_type).toBe("ephemeral");
      expect(JSON.stringify(emptyRes.blocks)).toMatch(/plan sync|plan init/i);

      // 3. Zero open initiatives (all SHIPPED) links to stage=all
      const emptyStore = new PlanStore(emptyId, db);
      emptyStore.addFeature({
        id: "001-all-done",
        name: "001-all-done",
        status: "SHIPPED",
        sp_total: 3,
      });
      const zeroOpenRes = await handleSlashCommand("plan features", emptyCtx);
      expect(zeroOpenRes.response_type).toBe("ephemeral");
      expect(JSON.stringify(zeroOpenRes.blocks)).toContain(
        "https://gwrk.gforge.ai/?project=empty-proj&view=initiatives&stage=all",
      );

      // 4. metadata-only emits counts and safe project-slug link without canaries
      const privateRes = await handleSlashCommand("plan features", privateCtx);
      expect(privateRes.response_type).toBe("ephemeral");
      const privateText = JSON.stringify(privateRes.blocks);
      expect(privateText).not.toContain("058-canary-secret-feature");
      expect(privateText).not.toContain("Canary Secret Feature Title");
      expect(privateText).not.toContain("canary-private-repo");
      expect(privateText).toContain(
        "https://gwrk.gforge.ai/?project=private-slug&view=initiatives&stage=open",
      );
    } finally {
      db.close();
    }
  });
});

describe("FR-005 / US-003 / TR-005: Plan-backed /gwrk status <feature> and open-first bare status", () => {
  it("FR-005: backs /gwrk status <feature> with PlanStore, open PRs, runs, and detail deep link", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-feature-status-"));
    tempDirs.push(tmp);
    const repo = initCommittedRepo(join(tmp, "alpha"), "org/alpha");
    const featureId = "058-portal-detail";
    const featureDir = join(repo, "specs", featureId);
    mkdirSync(join(featureDir, ".gwrk", "runs"), { recursive: true });
    writeFileSync(join(featureDir, "spec.md"), `# Spec ${featureId}\n`);
    writeFileSync(
      join(featureDir, ".gwrk", "runs", "2026-12-29_phase-02.json"),
      JSON.stringify({ exit_code: 0, phase_id: "phase-02" }),
    );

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
    store.addFeature({
      id: featureId,
      name: "Canary Feature Detail Title",
      status: "IN_PROGRESS",
      sp_total: 18,
    });
    for (let i = 1; i <= 8; i++) {
      store.addPhase({
        id: `${featureId}/phase-0${i}`,
        feature_id: featureId,
        name: `Canary Phase Title ${i}`,
        status: i === 1 ? "SHIPPED" : i === 2 ? "IN_PROGRESS" : "DEFINED",
        health: "CLEAN",
        sp_estimate: 2,
        seq: i,
      });
    }
    recordRun(
      {
        feature_id: featureId,
        phase_id: "phase-02",
        project_id: projectId,
        command: "ship",
        agent_backend: "agy",
        exit_code: 0,
        duration_s: 62,
        gate_result: "PASS",
        review_verdict: "GO",
        status: "open",
        pr_number: 418,
        pr_url: "https://github.com/org/alpha/pull/418",
      },
      db,
    );

    const routingService = createProjectRoutingService({ registry });
    const queueWithDispatch = {
      getQueue: vi.fn().mockReturnValue({
        active: [
          {
            featureId,
            phaseId: "phase-02",
            status: "running",
          },
        ],
        queued: [],
        throttled: false,
        paused: false,
      }),
      getDispatch: vi.fn().mockReturnValue({
        featureId,
        phaseId: "phase-02",
        status: "running",
      }),
      enqueue: vi.fn(),
      pause: vi.fn(),
    } as unknown as DispatchQueue;
    const viewerCtx = buildBaseContext(
      repo,
      projectId,
      routingService,
      db,
      undefined,
      {
        userId: SYNTHETIC_USER_VIEWER,
        queue: queueWithDispatch,
        portalOrigin: "https://gwrk.gforge.ai",
      },
    );

    try {
      const res = await handleSlashCommand(`status ${featureId}`, viewerCtx);
      expect(res.response_type).toBe("ephemeral");
      const texts = getSectionTexts(
        res.blocks as Array<{ type: string; text?: { text?: string } }>,
      );
      expect(texts.length).toBeGreaterThanOrEqual(1);
      for (const t of texts) {
        expect(t.length).toBeLessThan(3000);
      }
      expect(texts[0]).toMatch(/^\*System Resources:\* CPU 14\.2%, MEM 38\.7%/);
      const joined = texts.join("\n");
      expect(joined).toContain(featureId);
      expect(joined).toContain("IN_PROGRESS");
      expect(joined).toContain("18");
      expect(joined).toContain(`${featureId}/phase-01`);
      expect(joined).toContain(`${featureId}/phase-06`);
      expect(joined).not.toContain(`${featureId}/phase-07`);
      expect(joined).not.toContain(`${featureId}/phase-08`);
      expect(joined).toMatch(/and 2 more/i);
      expect(joined).toContain("418");
      expect(joined).toContain("GO");
      expect(joined).toContain("running");
      expect(joined).toContain(
        `https://gwrk.gforge.ai/?project=alpha&initiative=${featureId}`,
      );

      // Prefix resolution resolves 058 inside verified checkout
      const prefixRes = await handleSlashCommand("status 058", viewerCtx);
      expect(JSON.stringify(prefixRes.blocks)).toContain(
        `https://gwrk.gforge.ai/?project=alpha&initiative=${featureId}`,
      );

      // metadata-only redacts titles, phase names, PR URLs, and initiative slug in link
      registry.enrollProject({
        ...SYNTHETIC_PROJECT_ALPHA,
        projectId,
        slug: "private-slug",
        repoSlug: "org/alpha",
        notificationPolicy: "metadata-only",
        legacyProjectIds: [],
        localRoot: repo,
      });
      const redacted = await handleSlashCommand(
        `status ${featureId}`,
        viewerCtx,
      );
      const redactedText = JSON.stringify(redacted.blocks);
      expect(redactedText).not.toContain("Canary Feature Detail Title");
      expect(redactedText).not.toContain("Canary Phase Title 1");
      expect(redactedText).not.toContain("github.com/org/alpha/pull/418");
      expect(redactedText).not.toContain("2026-12-29_phase-02.json");
      expect(redactedText).not.toContain(`initiative=${featureId}`);
      expect(redactedText).toContain(
        "https://gwrk.gforge.ai/?project=private-slug&view=overview",
      );

      // When checkout is deleted, falls back to project-scoped PlanStore lookup
      registry.enrollProject({
        ...SYNTHETIC_PROJECT_ALPHA,
        projectId,
        slug: "alpha",
        repoSlug: "org/alpha",
        notificationPolicy: "full",
        legacyProjectIds: [],
        localRoot: repo,
        mirrorPath: null,
      });
      rmSync(repo, { recursive: true, force: true });
      const dbOnlyRes = await handleSlashCommand(
        `status ${featureId}`,
        viewerCtx,
      );
      const dbOnlyText = JSON.stringify(dbOnlyRes.blocks);
      expect(dbOnlyText).toContain(featureId);
      expect(dbOnlyText).toContain(
        `https://gwrk.gforge.ai/?project=alpha&initiative=${featureId}`,
      );
    } finally {
      db.close();
    }
  });

  it("FR-005: enriches bare /gwrk status with open-first initiatives, 3-shipped fallback, hint, and catalog link", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-bare-status-links-"));
    tempDirs.push(tmp);
    const openRepo = initCommittedRepo(join(tmp, "open"), "org/open");
    const shippedRepo = initCommittedRepo(join(tmp, "shipped"), "org/shipped");
    const openId = resolveProjectId(openRepo);
    const shippedId = resolveProjectId(shippedRepo);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });

    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId: openId,
      slug: "open-proj",
      repoSlug: "org/open",
      legacyProjectIds: [],
      localRoot: openRepo,
      slack: {
        workspaceId: SYNTHETIC_WORKSPACE_ID,
        channelId: "C_OPEN",
        sharedChannel: false,
      },
    });
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId: shippedId,
      slug: "shipped-proj",
      repoSlug: "org/shipped",
      legacyProjectIds: [],
      localRoot: shippedRepo,
      slack: {
        workspaceId: SYNTHETIC_WORKSPACE_ID,
        channelId: "C_SHIPPED",
        sharedChannel: false,
      },
    });
    for (const pid of [openId, shippedId]) {
      registry.setRoleBinding({
        projectId: pid,
        principalType: "slack_user",
        principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_VIEWER}`,
        role: "viewer",
      });
    }

    const openStore = new PlanStore(openId, db);
    for (let i = 1; i <= 7; i++) {
      const fid = `0${60 + i}-open-work`;
      openStore.addFeature({
        id: fid,
        name: fid,
        status: i <= 2 ? "IN_PROGRESS" : "DEFINED",
        sp_total: 3,
      });
      openStore.addPhase({
        id: `${fid}/phase-01`,
        feature_id: fid,
        name: `Phase ${i}`,
        status: i <= 2 ? "IN_PROGRESS" : "PLANNED",
        health: "CLEAN",
        sp_estimate: 3,
        seq: 1,
      });
    }

    const shippedStore = new PlanStore(shippedId, db);
    for (let i = 1; i <= 5; i++) {
      const fid = `00${i}-shipped-item`;
      shippedStore.addFeature({
        id: fid,
        name: fid,
        status: "SHIPPED",
        sp_total: 2,
      });
      shippedStore.addPhase({
        id: `${fid}/phase-01`,
        feature_id: fid,
        name: `Done ${i}`,
        status: "SHIPPED",
        health: "CLEAN",
        sp_estimate: 2,
        seq: 1,
      });
    }

    const routingService = createProjectRoutingService({ registry });
    const openCtx = buildBaseContext(
      openRepo,
      openId,
      routingService,
      db,
      undefined,
      {
        userId: SYNTHETIC_USER_VIEWER,
        channelId: "C_OPEN",
        portalOrigin: "https://gwrk.gforge.ai",
      },
    );
    const shippedCtx = buildBaseContext(
      shippedRepo,
      shippedId,
      routingService,
      db,
      undefined,
      {
        userId: SYNTHETIC_USER_VIEWER,
        channelId: "C_SHIPPED",
        portalOrigin: "https://gwrk.gforge.ai",
      },
    );

    try {
      // Open initiatives present -> stage=open link + /gwrk status hint
      const openRes = await handleSlashCommand("status", openCtx);
      const openTexts = getSectionTexts(
        openRes.blocks as Array<{ type: string; text?: { text?: string } }>,
      );
      expect(openTexts).toHaveLength(4);
      expect(openTexts[2]).toContain("/gwrk status ");
      expect(openTexts[2]).toContain(
        "https://gwrk.gforge.ai/?project=open-proj&view=initiatives&stage=open",
      );

      // All shipped -> 3 most recently shipped descending + stage=all link
      const shippedRes = await handleSlashCommand("status", shippedCtx);
      const shippedTexts = getSectionTexts(
        shippedRes.blocks as Array<{ type: string; text?: { text?: string } }>,
      );
      expect(shippedTexts).toHaveLength(4);
      expect(shippedTexts[2]).toContain("005-shipped-item");
      expect(shippedTexts[2]).toContain("004-shipped-item");
      expect(shippedTexts[2]).toContain("003-shipped-item");
      expect(shippedTexts[2]).not.toContain("002-shipped-item");
      expect(shippedTexts[2]).not.toContain("001-shipped-item");
      expect(shippedTexts[2].indexOf("005-shipped-item")).toBeLessThan(
        shippedTexts[2].indexOf("004-shipped-item"),
      );
      expect(shippedTexts[2]).toContain(
        "https://gwrk.gforge.ai/?project=shipped-proj&view=initiatives&stage=all",
      );
    } finally {
      db.close();
    }
  });

  it("FR-005: redacts legacy /gwrk status <feature> fallback under metadata-only when absent from PlanStore", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-legacy-redact-"));
    tempDirs.push(tmp);
    const repo = initCommittedRepo(
      join(tmp, "private-legacy"),
      "org/canary-private-legacy",
    );
    const legacyFeatureId = "099-canary-secret-legacy";
    const diskRunFile = "2026-12-29_secret_disk_run.json";
    const runsDir = join(repo, "specs", legacyFeatureId, ".gwrk", "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(
      join(runsDir, diskRunFile),
      JSON.stringify({ exit_code: 0, phase_id: "phase-09-secret" }),
    );

    const projectId = resolveProjectId(repo);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId,
      slug: "private-slug",
      repoSlug: "org/canary-private-legacy",
      notificationPolicy: "metadata-only",
      legacyProjectIds: [],
      localRoot: repo,
    });
    registry.setRoleBinding({
      projectId,
      principalType: "slack_user",
      principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_VIEWER}`,
      role: "viewer",
    });

    // Seed a different feature in PlanStore so lazy hydration does not import 099-canary-secret-legacy
    const store = new PlanStore(projectId, db);
    store.addFeature({
      id: "001-existing-feature",
      name: "001-existing-feature",
      status: "SHIPPED",
      sp_total: 1,
    });

    recordRun(
      {
        feature_id: legacyFeatureId,
        phase_id: "phase-09-secret",
        project_id: projectId,
        command: "ship",
        agent_backend: "canary-agent",
        exit_code: 0,
        duration_s: 42,
        gate_result: "PASS",
        review_verdict: "GO",
      },
      db,
    );

    const queueWithDispatch = {
      getQueue: vi.fn().mockReturnValue({
        active: [
          {
            featureId: legacyFeatureId,
            phaseId: "phase-09-secret",
            status: "running",
          },
        ],
        queued: [],
        throttled: false,
        paused: false,
      }),
      getDispatch: vi.fn((fid: string) =>
        fid === legacyFeatureId
          ? {
              featureId: legacyFeatureId,
              phaseId: "phase-09-secret",
              status: "running",
            }
          : undefined,
      ),
      enqueue: vi.fn(),
      pause: vi.fn(),
    } as unknown as DispatchQueue;

    const routingService = createProjectRoutingService({ registry });
    const viewerCtx = buildBaseContext(
      repo,
      projectId,
      routingService,
      db,
      undefined,
      {
        userId: SYNTHETIC_USER_VIEWER,
        queue: queueWithDispatch,
        portalOrigin: "https://gwrk.gforge.ai",
      },
    );

    try {
      // Prefix lookup expands 099 -> 099-canary-secret-legacy; all sensitive identifiers must stay redacted
      const activeRes = await handleSlashCommand("status 099", viewerCtx);
      expect(activeRes.response_type).toBe("ephemeral");
      const activeText = JSON.stringify(activeRes.blocks);
      expect(activeText).toContain("*Active dispatch:* running");
      expect(activeText).toContain("*Recent runs:* 1");
      expect(activeText).toContain("exit 0");
      expect(activeText).toContain("gate PASS");
      expect(activeText).toContain("review GO");
      expect(activeText).toContain("*Ship runs on disk:* 1");
      expect(activeText).toContain(
        "https://gwrk.gforge.ai/?project=private-slug&view=overview",
      );
      for (const canary of [
        legacyFeatureId,
        "phase-09-secret",
        "canary-agent",
        diskRunFile,
        "canary-private-legacy",
      ]) {
        expect(activeText).not.toContain(canary);
      }

      // Empty runs fallback under metadata-only must also omit feature ID
      const emptyFeatureId = "098-canary-empty-legacy";
      const emptyRes = await handleSlashCommand(
        `status ${emptyFeatureId}`,
        viewerCtx,
      );
      expect(emptyRes.response_type).toBe("ephemeral");
      const emptyText = JSON.stringify(emptyRes.blocks);
      expect(emptyText).toContain("*No dispatch runs found.*");
      expect(emptyText).not.toContain(emptyFeatureId);
    } finally {
      db.close();
    }
  });

  it("FR-005: resolves PLANNED PlanStore feature despite prefix-matching regular file while still blocking external symlink", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-regular-file-prefix-"));
    tempDirs.push(tmp);
    const repo = initCommittedRepo(join(tmp, "alpha"), "org/alpha");
    const foreignRepo = initCommittedRepo(join(tmp, "beta"), "org/beta");
    const specsDir = join(repo, "specs");
    mkdirSync(specsDir, { recursive: true });
    // Regular files sharing prefixes with PLANNED features (no specs/<feature>/ directory yet)
    writeFileSync(join(specsDir, "058-notes.md"), "# Notes\n");
    writeFileSync(
      join(specsDir, "058-planned-feature-notes.md"),
      "# Planned Feature Notes\n",
    );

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
    store.addFeature({
      id: "058-planned-feature",
      name: "Planned Feature Without Spec Dir",
      status: "PLANNED",
      sp_total: 5,
    });
    store.addPhase({
      id: "058-planned-feature/phase-01",
      feature_id: "058-planned-feature",
      name: "Initial Planned Phase",
      status: "PLANNED",
      health: "CLEAN",
      sp_estimate: 5,
      seq: 1,
    });

    const routingService = createProjectRoutingService({ registry });
    const viewerCtx = buildBaseContext(
      repo,
      projectId,
      routingService,
      db,
      undefined,
      {
        userId: SYNTHETIC_USER_VIEWER,
        portalOrigin: "https://gwrk.gforge.ai",
      },
    );

    try {
      // Exact PLANNED feature lookup succeeds despite prefix-matching regular file specs/058-planned-feature-notes.md
      const exactRes = await handleSlashCommand(
        "status 058-planned-feature",
        viewerCtx,
      );
      expect(exactRes.response_type).toBe("ephemeral");
      const exactText = JSON.stringify(exactRes.blocks);
      expect(exactText).toContain("058-planned-feature");
      expect(exactText).toContain("Planned Feature Without Spec Dir");
      expect(exactText).toContain("Initial Planned Phase");
      expect(exactText).toContain(
        "https://gwrk.gforge.ai/?project=alpha&initiative=058-planned-feature",
      );

      // Numeric prefix lookup also succeeds despite regular file specs/058-notes.md
      const prefixRes = await handleSlashCommand("status 058", viewerCtx);
      const prefixText = JSON.stringify(prefixRes.blocks);
      expect(prefixText).toContain("058-planned-feature");
      expect(prefixText).toContain("Planned Feature Without Spec Dir");

      // Adding a prefix-matching external symlink MUST still block PlanStore lookup
      const foreignFeatureDir = join(foreignRepo, "specs", "058-foreign");
      mkdirSync(foreignFeatureDir, { recursive: true });
      symlinkSync(
        foreignFeatureDir,
        join(specsDir, "058-foreign-escape"),
        "dir",
      );
      const escapedRes = await handleSlashCommand("status 058", viewerCtx);
      const escapedText = JSON.stringify(escapedRes.blocks);
      expect(escapedText).not.toContain("Planned Feature Without Spec Dir");
      expect(escapedText).toContain("No dispatch runs found");
    } finally {
      db.close();
    }
  });
});

describe("FR-006 / US-004 / TR-006: Deep-linked /gwrk adr list summaries and /gwrk logs verdicts", () => {
  it("FR-006: adds Proposed/Decided summary to adr list and server deep links to adr list and logs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-adr-logs-"));
    tempDirs.push(tmp);
    const repo = initCommittedRepo(join(tmp, "alpha"), "org/alpha");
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

    // Large tabular .gwrk/decisions/index.md (> 3500 chars) with 12 Decided and 2 Proposed rows
    const decidedRows = Array.from({ length: 12 }, (_, idx) => {
      const num = String(idx + 1).padStart(3, "0");
      const pad = "CANARY_DECIDED_CONSTRAINT_".repeat(8);
      return `| ADR-${num} | Core scope ${num} | Decided | ${pad}constraint ${num}. |`;
    });
    const proposedRows = [
      "| ADR-013 | Project architecture target | Proposed | CANARY_PROPOSED_CONSTRAINT future target rules require ratification. |",
      "| ADR-015 | Hosted release automation | Proposed | CANARY_PROPOSED_RELEASE standby compatibility checks before startup. |",
    ];
    const decisionsDir = join(repo, ".gwrk", "decisions");
    mkdirSync(decisionsDir, { recursive: true });
    const indexPath = join(decisionsDir, "index.md");
    const fullIndex = [
      "# Architecture Decision Index",
      "",
      "| ADR | Scope | Status | Constraint |",
      "|---|---|---|---|",
      ...decidedRows,
      ...proposedRows,
    ].join("\n");
    expect(fullIndex.length).toBeGreaterThan(3500);
    writeFileSync(indexPath, fullIndex);

    // Verified disk run manifest + matching SQLite run
    const featureId = "058-portal-detail";
    const runsDir = join(repo, "specs", featureId, ".gwrk", "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(
      join(runsDir, "2026-12-29_ship_phase-02.json"),
      JSON.stringify({
        feature_id: featureId,
        phase_id: "phase-02",
        agent_backend: "agy",
        exit_code: 0,
        duration_s: 47,
        gate_result: "PASS",
        review_verdict: "GO",
      }),
    );
    const latestRunId = recordRun(
      {
        feature_id: featureId,
        phase_id: "phase-02",
        project_id: projectId,
        command: "ship",
        agent_backend: "agy",
        exit_code: 0,
        duration_s: 47,
        gate_result: "PASS",
        review_verdict: "GO",
      },
      db,
    );

    const routingService = createProjectRoutingService({ registry });
    const viewerCtx = buildBaseContext(
      repo,
      projectId,
      routingService,
      db,
      undefined,
      {
        userId: SYNTHETIC_USER_VIEWER,
        portalOrigin: "https://gwrk.gforge.ai",
      },
    );

    try {
      // 1. /gwrk adr list summarizes Proposed first + /gwrk adr decide hint + Decided count + Proposed link
      const adrRes = await handleSlashCommand("adr list", viewerCtx);
      expect(adrRes.response_type).toBe("ephemeral");
      const adrTexts = getSectionTexts(
        adrRes.blocks as Array<{ type: string; text?: { text?: string } }>,
      );
      expect(adrTexts.length).toBeGreaterThanOrEqual(1);
      for (const t of adrTexts) {
        expect(t.length).toBeLessThan(3000);
      }
      const adrJoined = adrTexts.join("\n");
      expect(adrJoined).toContain("ADR-013");
      expect(adrJoined).toContain("ADR-015");
      expect(adrJoined).toContain("/gwrk adr decide");
      expect(adrJoined).toContain("12");
      expect(adrJoined).toContain(
        "https://gwrk.gforge.ai/?project=alpha&view=decisions&status=Proposed",
      );

      // 2. /gwrk logs <feature> includes verdict fields and SQLite runId deep link
      const logsRes = await handleSlashCommand(`logs ${featureId}`, viewerCtx);
      expect(logsRes.response_type).toBe("ephemeral");
      const logsJoined = JSON.stringify(logsRes.blocks);
      expect(logsJoined).toContain("PASS");
      expect(logsJoined).toContain("phase-02");
      expect(logsJoined).toContain("agy");
      expect(logsJoined).toContain("47s");
      expect(logsJoined).toContain("GO");
      expect(logsJoined).toContain(
        `https://gwrk.gforge.ai/?project=alpha&initiative=${featureId}&run=${latestRunId}`,
      );

      // 3. /gwrk adr list with zero Proposed links to bare decisions view (no status=Proposed)
      writeFileSync(
        indexPath,
        [
          "# Architecture Decision Index",
          "",
          "| ADR | Scope | Status | Constraint |",
          "|---|---|---|---|",
          ...decidedRows.slice(0, 3),
        ].join("\n"),
      );
      const decidedOnlyRes = await handleSlashCommand("adr list", viewerCtx);
      const decidedOnlyText = JSON.stringify(decidedOnlyRes.blocks);
      expect(decidedOnlyText).toContain(
        "https://gwrk.gforge.ai/?project=alpha&view=decisions",
      );
      expect(decidedOnlyText).not.toContain("status=Proposed");

      // 4. metadata-only redaction on /gwrk adr list and /gwrk logs
      writeFileSync(indexPath, fullIndex);
      registry.enrollProject({
        ...SYNTHETIC_PROJECT_ALPHA,
        projectId,
        slug: "private-slug",
        repoSlug: "org/alpha",
        notificationPolicy: "metadata-only",
        legacyProjectIds: [],
        localRoot: repo,
      });
      const redactedAdr = await handleSlashCommand("adr list", viewerCtx);
      const redactedAdrText = JSON.stringify(redactedAdr.blocks);
      expect(redactedAdrText).toContain("2");
      expect(redactedAdrText).toContain("12");
      expect(redactedAdrText).not.toContain("CANARY_PROPOSED_CONSTRAINT");
      expect(redactedAdrText).not.toContain("CANARY_DECIDED_CONSTRAINT_");
      expect(redactedAdrText).toContain(
        "https://gwrk.gforge.ai/?project=private-slug&view=decisions",
      );

      const redactedLogs = await handleSlashCommand(
        `logs ${featureId}`,
        viewerCtx,
      );
      const redactedLogsText = JSON.stringify(redactedLogs.blocks);
      expect(redactedLogsText).toContain("PASS");
      expect(redactedLogsText).not.toContain("2026-12-29_ship_phase-02.json");
      expect(redactedLogsText).not.toContain(featureId);
      expect(redactedLogsText).toContain(
        "https://gwrk.gforge.ai/?project=private-slug&view=signals",
      );

      // 5. Negative paths: invalid portalOrigin omits link cleanly, malformed JSON reports parse failure
      registry.enrollProject({
        ...SYNTHETIC_PROJECT_ALPHA,
        projectId,
        slug: "alpha",
        repoSlug: "org/alpha",
        notificationPolicy: "full",
        legacyProjectIds: [],
        localRoot: repo,
      });
      const unsafeOriginCtx = buildBaseContext(
        repo,
        projectId,
        routingService,
        db,
        undefined,
        {
          userId: SYNTHETIC_USER_VIEWER,
          portalOrigin: "http://remote.example.com",
        },
      );
      const unsafeAdrRes = await handleSlashCommand(
        "adr list",
        unsafeOriginCtx,
      );
      expect(JSON.stringify(unsafeAdrRes.blocks)).not.toContain(
        "remote.example.com",
      );

      const malformedDir = join(
        repo,
        "specs",
        "059-malformed",
        ".gwrk",
        "runs",
      );
      mkdirSync(malformedDir, { recursive: true });
      writeFileSync(join(malformedDir, "bad.json"), "{invalid-json");
      const badLogRes = await handleSlashCommand(
        "logs 059-malformed",
        viewerCtx,
      );
      expect(JSON.stringify(badLogRes.blocks)).toContain(
        "_Could not parse log file._",
      );

      // Missing decision index reports missing-index guidance
      rmSync(indexPath);
      const missingIndexRes = await handleSlashCommand("adr list", viewerCtx);
      expect(JSON.stringify(missingIndexRes.blocks)).toContain(
        "No decision index found",
      );
    } finally {
      db.close();
    }
  });
});
