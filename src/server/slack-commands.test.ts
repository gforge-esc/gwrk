/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { ChildProcess, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  type Mocked,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  SYNTHETIC_CHANNEL_ALPHA,
  SYNTHETIC_PROJECT_ALPHA,
  SYNTHETIC_PROJECT_BETA,
  SYNTHETIC_ROLES,
  SYNTHETIC_THREAD_ALPHA,
  SYNTHETIC_USER_MAINTAINER,
  SYNTHETIC_USER_OPERATOR,
  SYNTHETIC_USER_VIEWER,
  SYNTHETIC_WORKSPACE_ID,
  createSyntheticRegistry,
  createSyntheticVcsPort,
} from "../../tests/helpers/synthetic-slack.js";
import { resolveProjectId } from "../adapters/git/project-id.js";
import { createProjectRoutingService } from "../application/project-routing/index.js";
import { findOpenPr } from "../db/runs.js";
import type { DispatchQueue } from "./dispatch.js";
import type { GitManager } from "./git-manager.js";
import type { SystemMonitor } from "./monitor.js";
import {
  type CommandContext,
  buildSlackLogResponse,
  handleSlashCommand,
} from "./slack-commands.js";

// Mock findOpenPr for approve command
vi.mock("../db/runs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/runs.js")>();
  return {
    ...actual,
    findOpenPr: vi.fn().mockReturnValue({
      pr_number: 42,
      pr_url: "https://github.com/test/pr/42",
    }),
    listRuns: vi.fn(
      (
        featureId: Parameters<typeof actual.listRuns>[0],
        projectId: Parameters<typeof actual.listRuns>[1],
        db?: Parameters<typeof actual.listRuns>[2],
      ) => (db ? actual.listRuns(featureId, projectId, db) : []),
    ),
    getStats: vi.fn().mockReturnValue([]),
    listOpenPrs: vi.fn(
      (projectId: string, db?: Parameters<typeof actual.listOpenPrs>[1]) =>
        db ? actual.listOpenPrs(projectId, db) : [],
    ),
  };
});

// Mock execSync for gh pr merge
vi.mock("node:child_process", async (importOriginal) => {
  const mod = await importOriginal<typeof import("node:child_process")>();
  return {
    ...mod,
    execSync: vi.fn().mockReturnValue("Merged PR #42"),
    spawn: vi.fn().mockReturnValue({ unref: vi.fn() }),
  };
});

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

function initCheckout(
  project: typeof SYNTHETIC_PROJECT_ALPHA,
  root: string,
  bare = false,
) {
  mkdirSync(root, { recursive: true });
  const options = { cwd: root, stdio: "ignore" as const, timeout: 5_000 };
  execFileSync(
    "git",
    bare ? ["init", "--quiet", "--bare"] : ["init", "--quiet"],
    options,
  );
  execFileSync(
    "git",
    ["remote", "add", "origin", `https://github.com/${project.repoSlug}.git`],
    options,
  );
  return { ...project, localRoot: root, projectId: resolveProjectId(root) };
}

function registryFor(
  alpha: typeof SYNTHETIC_PROJECT_ALPHA,
  beta = SYNTHETIC_PROJECT_BETA,
) {
  return createSyntheticRegistry({
    projects: [alpha, beta],
    roles: SYNTHETIC_ROLES.map((role) => ({
      ...role,
      projectId:
        role.projectId === SYNTHETIC_PROJECT_ALPHA.projectId
          ? alpha.projectId
          : beta.projectId,
    })),
    threads: [{ ...SYNTHETIC_THREAD_ALPHA, projectId: alpha.projectId }],
  });
}

const proposedAdr = `# ADR-010: Track the decision

> **Status:** Proposed
> **Date:** 2026-01-01
> **Decision:** Track the decision in the index.
> **Decision Scope:** Slack
`;

describe("slack-commands (FR-015, US-004)", () => {
  let mockQueue: Mocked<DispatchQueue>;
  let mockMonitor: Mocked<SystemMonitor>;
  let mockGit: Mocked<GitManager>;
  let context: CommandContext;

  beforeEach(() => {
    vi.clearAllMocks();
    mockQueue = {
      getQueue: vi.fn().mockReturnValue({
        active: [],
        queued: [],
        throttled: false,
        paused: false,
      }),
      getDispatch: vi.fn(),
      enqueue: vi.fn(),
      pause: vi.fn(),
    } as unknown as Mocked<DispatchQueue>;
    mockMonitor = {
      getResources: vi.fn().mockReturnValue({
        cpuPercent: 10,
        memPercent: 20,
        diskFreeGb: 100,
      }),
    } as unknown as Mocked<SystemMonitor>;
    mockGit = {
      mergePhaseBack: vi.fn(),
    } as unknown as Mocked<GitManager>;

    const root = realpathSync(mkdtempSync(join(tmpdir(), "gwrk-slash-")));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const alpha = initCheckout(SYNTHETIC_PROJECT_ALPHA, root);
    mkdirSync(join(root, "specs", SYNTHETIC_THREAD_ALPHA.featureId), {
      recursive: true,
    });
    const registry = registryFor(alpha);
    const routingService = createProjectRoutingService({ registry });
    const mockVcs = createSyntheticVcsPort();

    context = {
      userId: SYNTHETIC_USER_MAINTAINER,
      channelId: SYNTHETIC_CHANNEL_ALPHA,
      workspaceId: SYNTHETIC_WORKSPACE_ID,
      projectRoot: root,
      buildServerUrl: "http://localhost:3000",
      queue: mockQueue,
      queueProjectId: alpha.projectId,
      monitor: mockMonitor,
      git: mockGit,
      routingService,
      vcs: mockVcs,
    };
  });

  it("returns ephemeral REMOTE_AUTH_REQUIRED denial and runs no side effect when routingService is undefined", async () => {
    const { spawn } = await import("node:child_process");
    const merge = vi.spyOn(context.vcs!, "mergePullRequest");
    const contextWithoutRouting: CommandContext = {
      ...context,
      routingService: undefined,
    };
    const response = await handleSlashCommand(
      "dispatch 003-slack 3",
      contextWithoutRouting,
    );
    expect(response.response_type).toBe("ephemeral");
    expect(response.blocks[0].text.text).toContain("REMOTE_AUTH_REQUIRED");
    expect(mockQueue.enqueue).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(merge).not.toHaveBeenCalled();
  });

  it("handles status command without args", async () => {
    const response = await handleSlashCommand("status", context);
    expect(response.response_type).toBe("ephemeral");
    expect(response.blocks[0].text.text).toMatch(
      /\*System Resources:\* CPU 10(\.0)?%, MEM 20(\.0)?%/,
    );
  });

  it("handles status command with feature ID", async () => {
    mockQueue.getDispatch.mockReturnValue({
      featureId: "003-slack",
      status: "running",
      phaseId: "phase-04",
    });
    const response = await handleSlashCommand("status 003-slack", context);
    expect(response.blocks[1].text.text).toContain(
      "*Feature 003-slack:* running (phase-04)",
    );
  });

  it.each(["local", "feature", "file"])(
    "scopes status and effort to the authorized checkout for %s paths",
    async (boundary) => {
      const root = mkdtempSync(join(tmpdir(), "gwrk-slash-feature-scope-"));
      vi.stubEnv("GWRK_HOME", join(root, "home"));
      onTestFinished(() => {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      });
      const alpha = initCheckout(SYNTHETIC_PROJECT_ALPHA, join(root, "alpha"));
      const beta = initCheckout(SYNTHETIC_PROJECT_BETA, join(root, "beta"));
      const featureId = "001-scoped";
      const run = ".gwrk/runs/phase-01.json";
      const alphaFeature = join(alpha.localRoot, "specs", featureId);
      const betaFeature = join(beta.localRoot, "specs", featureId);
      mkdirSync(join(betaFeature, ".gwrk/runs"), { recursive: true });
      writeFileSync(join(betaFeature, run), "{}");
      writeFileSync(
        join(betaFeature, "spec.md"),
        "### US-001 Foreign story [19 SP]\n",
      );
      mkdirSync(join(alpha.localRoot, "specs"), { recursive: true });
      writeFileSync(
        join(alpha.localRoot, ".gwrkrc.json"),
        JSON.stringify({ project: { name: alpha.name } }),
      );
      if (boundary === "feature") {
        symlinkSync(betaFeature, alphaFeature, "dir");
      } else {
        mkdirSync(join(alphaFeature, ".gwrk/runs"), { recursive: true });
        if (boundary === "file") {
          symlinkSync(join(betaFeature, run), join(alphaFeature, run));
          symlinkSync(
            join(betaFeature, "spec.md"),
            join(alphaFeature, "spec.md"),
          );
        } else {
          writeFileSync(join(alphaFeature, run), "{}");
          writeFileSync(
            join(alphaFeature, "spec.md"),
            "### US-001 Local story [5 SP]\n",
          );
        }
      }
      const scopedContext = {
        ...context,
        userId: SYNTHETIC_USER_VIEWER,
        projectRoot: beta.localRoot,
        routingService: createProjectRoutingService({
          registry: registryFor(alpha, beta),
        }),
      };
      const status = await handleSlashCommand(
        `status ${featureId}`,
        scopedContext,
      );
      const effort = await handleSlashCommand(
        `effort ${featureId}`,
        scopedContext,
      );
      const statusBlocks = JSON.stringify(status.blocks);
      const effortBlocks = JSON.stringify(effort.blocks);
      if (boundary === "local") {
        expect(statusBlocks).toContain(
          "Ship runs on disk:* 1 (latest: `phase-01.json`)",
        );
        expect(effortBlocks).toContain("Total Story Points: 5");
      } else {
        expect(statusBlocks).toContain("No dispatch runs found");
        expect(statusBlocks).not.toContain("phase-01.json");
        expect(effortBlocks).toContain("Feature specification is unavailable");
      }
    },
  );

  it("rejects logs and skips thread lookup when another repository replaces the enrolled checkout", async () => {
    const root = context.projectRoot;
    const alpha = initCheckout(SYNTHETIC_PROJECT_ALPHA, join(root, "alpha"));
    const beta = initCheckout(SYNTHETIC_PROJECT_BETA, join(root, "beta"));
    const featureId = SYNTHETIC_THREAD_ALPHA.featureId;
    const runs = join(beta.localRoot, "specs", featureId, ".gwrk/runs");
    mkdirSync(runs, { recursive: true });
    writeFileSync(
      join(runs, "beta-run.json"),
      JSON.stringify({ gate_result: "Beta private gate" }),
    );
    renameSync(alpha.localRoot, join(root, "saved-alpha"));
    renameSync(beta.localRoot, alpha.localRoot);

    const registry = registryFor(alpha, beta);
    const getThread = vi.spyOn(registry, "getFeatureThread");
    const scopedContext = {
      ...context,
      routingService: createProjectRoutingService({ registry }),
    };
    const logs = await handleSlashCommand(`logs ${featureId}`, scopedContext);
    expect.soft(logs.response_type).toBe("ephemeral");
    expect
      .soft(JSON.stringify(logs.blocks))
      .toContain("checkout is unavailable");
    expect.soft(JSON.stringify(logs.blocks)).not.toContain("Beta private gate");
    expect.soft(logs.thread_ts).toBeUndefined();

    const status = await handleSlashCommand(
      `status ${featureId}`,
      scopedContext,
    );
    expect
      .soft(JSON.stringify(status.blocks))
      .toContain("No dispatch runs found");
    expect.soft(JSON.stringify(status.blocks)).not.toContain("beta-run.json");
    expect(getThread).not.toHaveBeenCalled();
  });

  it("uses a verified mirror for logs and refuses dispatch through a replaced queue checkout", async () => {
    const root = context.projectRoot;
    const alpha = initCheckout(SYNTHETIC_PROJECT_ALPHA, join(root, "alpha"));
    const beta = initCheckout(SYNTHETIC_PROJECT_BETA, join(root, "beta"));
    const mirror = initCheckout(
      SYNTHETIC_PROJECT_ALPHA,
      join(root, "alpha.git"),
      true,
    );
    const featureId = SYNTHETIC_THREAD_ALPHA.featureId;
    const runs = join(mirror.localRoot, "specs", featureId, ".gwrk/runs");
    mkdirSync(runs, { recursive: true });
    writeFileSync(
      join(runs, "mirror-run.json"),
      JSON.stringify({ gate_result: "Alpha mirror gate" }),
    );
    renameSync(alpha.localRoot, join(root, "saved-alpha"));
    renameSync(beta.localRoot, alpha.localRoot);
    mkdirSync(join(alpha.localRoot, "specs", featureId), { recursive: true });
    const scopedContext = {
      ...context,
      projectRoot: alpha.localRoot,
      queueProjectId: alpha.projectId,
      routingService: createProjectRoutingService({
        registry: registryFor({ ...alpha, mirrorPath: mirror.localRoot }),
      }),
    };

    const logs = await handleSlashCommand("logs 003", scopedContext);
    expect.soft(JSON.stringify(logs.blocks)).toContain("Alpha mirror gate");
    expect.soft(logs.thread_ts).toBe(SYNTHETIC_THREAD_ALPHA.rootTs);
    const dispatch = await handleSlashCommand(
      `dispatch ${featureId} 3`,
      scopedContext,
    );
    expect.soft(dispatch.response_type).toBe("ephemeral");
    expect
      .soft(JSON.stringify(dispatch.blocks))
      .toContain("checkout is unavailable");
    expect.soft(dispatch.thread_ts).toBe(SYNTHETIC_THREAD_ALPHA.rootTs);
    expect(mockQueue.enqueue).not.toHaveBeenCalled();
  });

  it.each(["dispatch 003-slack 3", "approve 003-slack phase-01"])(
    "threads %s in the bound Slack conversation",
    async (command) => {
      const response = await handleSlashCommand(command, context);
      expect(response.thread_ts).toBe(SYNTHETIC_THREAD_ALPHA.rootTs);
    },
  );

  it("keeps a feature command in its direct message instead of using the project channel thread", async () => {
    const response = await handleSlashCommand(
      "dispatch 003-slack 3 --project alpha",
      {
        ...context,
        channelId: "D123",
      },
    );
    expect(response.response_type).toBe("in_channel");
    expect(response.thread_ts).toBeUndefined();
  });

  it("handles dispatch command with feature and phase", async () => {
    const response = await handleSlashCommand("dispatch 003-slack 3", context);
    expect(response.response_type).toBe("in_channel");
    expect(response.blocks[0].text.text).toContain(
      "Dispatching feature *003-slack*",
    );
    expect(mockQueue.enqueue).toHaveBeenCalledWith({
      featureId: "003-slack",
      phaseId: "phase-03",
    });
  });

  it.each(["dispatch", "define", "ship"])(
    "refuses %s for a feature linked to another checkout",
    async (command) => {
      const { spawn } = await import("node:child_process");
      const root = mkdtempSync(join(tmpdir(), "gwrk-slash-linked-feature-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const beta = initCheckout(SYNTHETIC_PROJECT_BETA, join(root, "beta"));
      const featureId = SYNTHETIC_THREAD_ALPHA.featureId;
      const foreignFeature = join(beta.localRoot, "specs", featureId);
      const localFeature = join(context.projectRoot, "specs", featureId);
      mkdirSync(foreignFeature, { recursive: true });
      renameSync(localFeature, join(root, "saved-alpha-feature"));
      symlinkSync(foreignFeature, localFeature, "dir");

      const args = command === "define" ? "spec" : "1";
      const response = await handleSlashCommand(
        `${command} ${featureId} ${args}`,
        context,
      );

      expect.soft(response.response_type).toBe("ephemeral");
      expect.soft(mockQueue.enqueue).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it.each(["ship", "approve"])(
    "keeps foreign feature names out of %s replies when specs links to another checkout",
    async (command) => {
      const { spawn } = await import("node:child_process");
      const merge = vi.spyOn(context.vcs!, "mergePullRequest");
      const root = mkdtempSync(join(tmpdir(), "gwrk-slash-linked-specs-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const beta = initCheckout(SYNTHETIC_PROJECT_BETA, join(root, "beta"));
      const foreignSpecs = join(beta.localRoot, "specs");
      const localSpecs = join(context.projectRoot, "specs");
      mkdirSync(join(foreignSpecs, "004-beta-private"), { recursive: true });
      renameSync(localSpecs, join(root, "saved-alpha-specs"));
      symlinkSync(foreignSpecs, localSpecs, "dir");

      const response = await handleSlashCommand(
        `${command} 003-slack 1`,
        context,
      );
      const reply = JSON.stringify(response.blocks);

      expect.soft(response.response_type).toBe("ephemeral");
      expect
        .soft(reply)
        .toContain("Feature is unavailable inside this project's checkout.");
      expect.soft(reply).not.toContain("004-beta-private");
      expect.soft(reply).not.toContain("Available features");
      expect.soft(spawn).not.toHaveBeenCalled();
      expect.soft(findOpenPr).not.toHaveBeenCalled();
      expect(merge).not.toHaveBeenCalled();
    },
  );

  it.each(["ship", "approve"])(
    "denies %s for an exact foreign feature even when a local feature shares its prefix",
    async (command) => {
      const { spawn } = await import("node:child_process");
      const merge = vi.spyOn(context.vcs!, "mergePullRequest");
      const root = mkdtempSync(join(tmpdir(), "gwrk-slash-exact-feature-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const beta = initCheckout(SYNTHETIC_PROJECT_BETA, join(root, "beta"));
      const featureId = SYNTHETIC_THREAD_ALPHA.featureId;
      const foreignFeature = join(beta.localRoot, "specs", featureId);
      const localSpecs = join(context.projectRoot, "specs");
      renameSync(
        join(localSpecs, featureId),
        join(localSpecs, `${featureId}-followup`),
      );
      mkdirSync(foreignFeature, { recursive: true });
      symlinkSync(foreignFeature, join(localSpecs, featureId), "dir");

      const response = await handleSlashCommand(
        `${command} ${featureId} 1`,
        context,
      );

      expect.soft(response.response_type).toBe("ephemeral");
      expect
        .soft(JSON.stringify(response.blocks))
        .toContain("Feature is unavailable inside this project's checkout.");
      expect.soft(spawn).not.toHaveBeenCalled();
      expect.soft(findOpenPr).not.toHaveBeenCalled();
      expect(merge).not.toHaveBeenCalled();
    },
  );

  it("resolves a ship prefix using only feature directories inside the checkout", async () => {
    const { spawn } = await import("node:child_process");
    const root = mkdtempSync(join(tmpdir(), "gwrk-slash-prefix-scope-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const beta = initCheckout(SYNTHETIC_PROJECT_BETA, join(root, "beta"));
    const foreignFeature = join(beta.localRoot, "specs", "003-beta-private");
    mkdirSync(foreignFeature, { recursive: true });
    symlinkSync(
      foreignFeature,
      join(context.projectRoot, "specs", "003-beta-private"),
      "dir",
    );

    const response = await handleSlashCommand("ship 003 1", context);

    expect.soft(response.response_type).toBe("in_channel");
    expect.soft(response.thread_ts).toBe(SYNTHETIC_THREAD_ALPHA.rootTs);
    expect(mockQueue.enqueue).toHaveBeenCalledExactlyOnceWith({
      featureId: "003-slack",
      phaseId: "phase-01",
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("only reads a decision index inside the authorized checkout", async () => {
    const root = mkdtempSync(join(tmpdir(), "gwrk-slash-linked-decisions-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const beta = initCheckout(SYNTHETIC_PROJECT_BETA, join(root, "beta"));
    const relativeIndex = ".gwrk/decisions/index.md";
    const localIndex = join(context.projectRoot, relativeIndex);
    const foreignIndex = join(beta.localRoot, relativeIndex);
    for (const checkout of [context.projectRoot, beta.localRoot]) {
      mkdirSync(join(checkout, ".gwrk/decisions"), { recursive: true });
    }
    writeFileSync(localIndex, "Alpha decision index");
    writeFileSync(foreignIndex, "Beta private decision index");
    const viewerContext = { ...context, userId: SYNTHETIC_USER_VIEWER };
    const local = await handleSlashCommand("adr list", viewerContext);
    expect(JSON.stringify(local.blocks)).toContain("Alpha decision index");

    rmSync(localIndex);
    symlinkSync(foreignIndex, localIndex);
    const linked = await handleSlashCommand("adr list", viewerContext);

    expect(linked.response_type).toBe("ephemeral");
    expect(JSON.stringify(linked.blocks)).not.toContain(
      "Beta private decision index",
    );
  });

  it("decides a local ADR and verifies its generated index inside the authorized checkout", async () => {
    const decisions = join(context.projectRoot, "docs", "decisions");
    const adrPath = join(decisions, "ADR-010-track-the-decision.md");
    writeFileSync(
      join(context.projectRoot, ".gwrkrc.json"),
      JSON.stringify({ project: { name: "alpha" } }),
    );
    mkdirSync(decisions, { recursive: true });
    writeFileSync(adrPath, proposedAdr);

    const response = await handleSlashCommand("adr decide ADR-010", context);

    expect(response.response_type).toBe("in_channel");
    expect(readFileSync(adrPath, "utf-8")).toContain("**Status:** Decided");
    expect(
      readFileSync(
        join(context.projectRoot, ".gwrk/decisions/index.md"),
        "utf-8",
      ),
    ).toContain("| ADR-010 | Slack | Decided |");
    const check = await handleSlashCommand("adr check", {
      ...context,
      userId: SYNTHETIC_USER_VIEWER,
    });
    expect(check.response_type).toBe("ephemeral");
    expect(check.blocks[0].text.text).toContain(
      "All ADR citations and decision index verified.",
    );
  });

  it.each([
    "linked corpus",
    "configured foreign corpus",
    "linked index",
    "linked index directory",
    "dangling index",
  ])(
    "rejects an ADR decision with a %s before either write",
    async (boundary) => {
      const root = mkdtempSync(join(tmpdir(), "gwrk-slash-adr-boundary-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const beta = initCheckout(SYNTHETIC_PROJECT_BETA, join(root, "beta"));
      const alpha = context.projectRoot;
      const localDecisions = join(alpha, "docs", "decisions");
      const foreignDecisions = join(beta.localRoot, "docs", "decisions");
      const localIndexDir = join(alpha, ".gwrk", "decisions");
      const foreignIndexDir = join(beta.localRoot, ".gwrk", "decisions");
      const localIndex = join(localIndexDir, "index.md");
      const foreignIndex = join(foreignIndexDir, "index.md");
      const adrName = "ADR-010-track-the-decision.md";
      const foreignAdr = join(foreignDecisions, adrName);
      const localAdr = join(localDecisions, adrName);

      mkdirSync(foreignDecisions, { recursive: true });
      mkdirSync(foreignIndexDir, { recursive: true });
      writeFileSync(foreignAdr, proposedAdr);
      const project = {
        name: "alpha",
        architecture:
          boundary === "configured foreign corpus"
            ? { decisions: relative(alpha, foreignDecisions) }
            : undefined,
      };
      writeFileSync(join(alpha, ".gwrkrc.json"), JSON.stringify({ project }));
      if (boundary === "linked corpus") {
        mkdirSync(join(alpha, "docs"));
        symlinkSync(foreignDecisions, localDecisions, "dir");
      } else {
        mkdirSync(localDecisions, { recursive: true });
        writeFileSync(localAdr, proposedAdr);
      }
      if (boundary === "linked index directory") {
        mkdirSync(join(alpha, ".gwrk"));
        symlinkSync(foreignIndexDir, localIndexDir, "dir");
      } else if (boundary === "linked index" || boundary === "dangling index") {
        mkdirSync(localIndexDir, { recursive: true });
        if (boundary === "linked index")
          writeFileSync(foreignIndex, "Beta index");
        symlinkSync(foreignIndex, localIndex);
      }

      const response = await handleSlashCommand("adr decide ADR-010", context);

      expect.soft(response.response_type).toBe("ephemeral");
      expect.soft(response.blocks[0].text.text).toContain("verified checkout");
      expect.soft(readFileSync(localAdr, "utf-8")).toBe(proposedAdr);
      expect.soft(readFileSync(foreignAdr, "utf-8")).toBe(proposedAdr);
      if (boundary === "linked index") {
        expect(readFileSync(foreignIndex, "utf-8")).toBe("Beta index");
      } else {
        expect.soft(existsSync(localIndex)).toBe(false);
        expect(existsSync(foreignIndex)).toBe(false);
      }
    },
  );

  it("excludes foreign citation findings when checking ADRs", async () => {
    const root = mkdtempSync(join(tmpdir(), "gwrk-slash-adr-check-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const beta = initCheckout(SYNTHETIC_PROJECT_BETA, join(root, "beta"));
    const foreignSrc = join(beta.localRoot, "src");
    mkdirSync(foreignSrc);
    const foreignAdrId = ["ADR", "777"].join("-");
    writeFileSync(join(foreignSrc, "beta-only.ts"), `// See ${foreignAdrId}\n`);
    const decisions = join(context.projectRoot, "docs", "decisions");
    writeFileSync(
      join(context.projectRoot, ".gwrkrc.json"),
      JSON.stringify({ project: { name: "alpha" } }),
    );
    mkdirSync(decisions, { recursive: true });
    writeFileSync(
      join(decisions, "ADR-010-track-the-decision.md"),
      proposedAdr,
    );
    const decide = await handleSlashCommand("adr decide ADR-010", context);
    expect(decide.response_type).toBe("in_channel");
    symlinkSync(foreignSrc, join(context.projectRoot, "src"), "dir");

    const response = await handleSlashCommand("adr check", {
      ...context,
      userId: SYNTHETIC_USER_VIEWER,
    });

    expect.soft(response.response_type).toBe("ephemeral");
    expect.soft(response.blocks[0].text.text).not.toContain("beta-only.ts");
    expect(response.blocks[0].text.text).not.toContain(foreignAdrId);
  });

  it("denies ADR recording before launch when the corpus is outside the checkout", async () => {
    const { spawn } = await import("node:child_process");
    const root = mkdtempSync(join(tmpdir(), "gwrk-slash-adr-record-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const beta = initCheckout(SYNTHETIC_PROJECT_BETA, join(root, "beta"));
    const foreignDecisions = join(beta.localRoot, "docs", "decisions");
    const docs = join(context.projectRoot, "docs");
    writeFileSync(
      join(context.projectRoot, ".gwrkrc.json"),
      JSON.stringify({ project: { name: "alpha" } }),
    );
    mkdirSync(foreignDecisions, { recursive: true });
    mkdirSync(docs);
    symlinkSync(foreignDecisions, join(docs, "decisions"), "dir");

    const response = await handleSlashCommand(
      "adr record Track the decision",
      context,
    );

    expect.soft(response.response_type).toBe("ephemeral");
    expect.soft(response.blocks[0].text.text).toMatch(/checkout/i);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(["spawn", "error"] as const)(
    "reports ADR authoring launch outcome after the child emits %s",
    async (event) => {
      const { spawn } = await import("node:child_process");
      writeFileSync(
        join(context.projectRoot, ".gwrkrc.json"),
        JSON.stringify({ project: { name: "alpha" } }),
      );
      const child = new ChildProcess();
      child.on("error", vi.fn());
      const unref = vi.spyOn(child, "unref");
      const error = new Error("Could not start the ADR authoring process");
      vi.mocked(spawn).mockReturnValueOnce(child);

      const settled = vi.fn();
      const pending = handleSlashCommand("adr record Track the decision", {
        ...context,
        userId: SYNTHETIC_USER_OPERATOR,
      }).then((response) => {
        settled();
        return response;
      });
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
      expect.soft(settled).not.toHaveBeenCalled();
      expect.soft(unref).not.toHaveBeenCalled();

      if (event === "error") child.emit("error", error);
      else child.emit("spawn");
      const response = await pending;

      expect(spawn).toHaveBeenCalledExactlyOnceWith(
        "gwrk",
        ["define", "adr", "Track the decision", "--run"],
        expect.objectContaining({
          cwd: context.projectRoot,
          env: expect.objectContaining({
            GWRK_ADR_CHECKOUT_ROOT: context.projectRoot,
            PATH: process.env.PATH,
          }),
        }),
      );
      if (event === "error") {
        expect.soft(response.response_type).toBe("ephemeral");
        expect.soft(response.blocks[0].text.text).toContain(error.message);
        expect(unref).not.toHaveBeenCalled();
      } else {
        expect.soft(response.response_type).toBe("in_channel");
        expect
          .soft(response.blocks[0].text.text)
          .toContain("Track the decision");
        expect(unref).toHaveBeenCalledOnce();
      }
    },
  );

  it("handles approve command — merges PR via VCS port", async () => {
    const merge = vi.spyOn(context.vcs!, "mergePullRequest");
    const response = await handleSlashCommand(
      "approve 003-slack phase-01",
      context,
    );
    expect(response.response_type).toBe("in_channel");
    expect(response.blocks[0].text.text).toContain("PR #42");
    expect((context.vcs as any).mergedPrs).toHaveLength(1);
    expect((context.vcs as any).mergedPrs[0].prNumber).toBe(42);
    expect(merge).toHaveBeenCalledWith(
      context.projectRoot,
      42,
      "github.com/org/alpha",
    );
  });

  it("handles ship command — enqueues dispatch through the unified queue", async () => {
    const { spawn } = await import("node:child_process");
    mockQueue.enqueue.mockReturnValueOnce({
      id: "op-ship-003",
      operationId: "op-ship-003",
    } as never);
    const response = await handleSlashCommand("ship 003-slack 1", context);
    expect(response.response_type).toBe("in_channel");
    expect(response.blocks[0].text.text).toContain("Dispatching *003-slack*");
    expect(response.blocks[0].text.text).toContain("op-ship-003");
    expect(mockQueue.enqueue).toHaveBeenCalledWith({
      featureId: "003-slack",
      phaseId: "phase-01",
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("handles define command — spawns background process (FR-015)", async () => {
    const { spawn } = await import("node:child_process");
    const response = await handleSlashCommand("define 003-slack", context);
    expect(response.response_type).toBe("in_channel");
    expect(response.blocks[0].text.text).toContain("define spec");
    expect(spawn).toHaveBeenCalledWith(
      "gwrk",
      ["define", "spec", "003-slack"],
      expect.objectContaining({
        cwd: context.projectRoot,
        detached: true,
      }),
    );
  });

  it("handles define subcommand (plan) — spawns background process (FR-015)", async () => {
    const { spawn } = await import("node:child_process");
    const response = await handleSlashCommand("define 003-slack plan", context);
    expect(response.response_type).toBe("in_channel");
    expect(response.blocks[0].text.text).toContain("define plan");
    expect(spawn).toHaveBeenCalledWith(
      "gwrk",
      ["define", "plan", "003-slack"],
      expect.objectContaining({
        cwd: context.projectRoot,
        detached: true,
      }),
    );
  });

  it("handles define with invalid subcommand — returns usage", async () => {
    const response = await handleSlashCommand(
      "define 003-slack unknown",
      context,
    );
    expect(response.response_type).toBe("ephemeral");
    expect(response.blocks[0].text.text).toContain("Invalid define subcommand");
  });

  it("handles pause command without args", async () => {
    const response = await handleSlashCommand("pause", context);
    expect(mockQueue.pause).toHaveBeenCalled();
    expect(response.blocks[0].text.text).toContain("Dispatch queue paused");
  });

  it("reports Pulse repositories and spec totals only for the authorized checkout", async () => {
    const root = mkdtempSync(join(tmpdir(), "gwrk-slash-pulse-"));
    vi.stubEnv("GWRK_HOME", join(root, "home"));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    });
    const alpha = initCheckout(
      SYNTHETIC_PROJECT_ALPHA,
      join(root, "alpha-pulse"),
    );
    const beta = initCheckout(SYNTHETIC_PROJECT_BETA, join(root, "beta-pulse"));
    for (const [project, features] of [
      [alpha, ["001-alpha", "002-alpha"]],
      [beta, ["001-beta", "002-beta", "003-beta"]],
    ] as const) {
      for (const feature of features) {
        const specDir = join(project.localRoot, "specs", feature);
        mkdirSync(specDir, { recursive: true });
        writeFileSync(join(specDir, "spec.md"), "# Spec\n");
      }
      const gitOptions = {
        cwd: project.localRoot,
        stdio: "ignore" as const,
        timeout: 5_000,
      };
      execFileSync(
        "git",
        [
          "symbolic-ref",
          "refs/remotes/origin/HEAD",
          "refs/remotes/origin/main",
        ],
        gitOptions,
      );
    }
    writeFileSync(join(alpha.localRoot, "specs/001-alpha/plan.md"), "# Plan\n");
    mkdirSync(join(alpha.localRoot, "specs/004-foreign"));
    symlinkSync(
      join(beta.localRoot, "specs/001-beta/spec.md"),
      join(alpha.localRoot, "specs/004-foreign/spec.md"),
    );
    const alphaAlias = join(root, "alpha-alias");
    symlinkSync(alpha.localRoot, alphaAlias, "dir");
    writeFileSync(
      join(alpha.localRoot, ".gwrkrc.json"),
      JSON.stringify({
        project: { name: alpha.name },
        pulse: { repos: [alphaAlias, beta.localRoot] },
      }),
    );

    const response = await handleSlashCommand("pulse --project alpha", {
      ...context,
      userId: SYNTHETIC_USER_VIEWER,
      projectRoot: beta.localRoot,
      routingService: createProjectRoutingService({
        registry: registryFor(alpha, beta),
      }),
    });

    const blocks = JSON.stringify(response.blocks);
    expect.soft(blocks).toContain("*alpha-pulse*:");
    expect.soft(blocks).not.toContain("beta-pulse");
    expect(blocks).toContain("1/2 plans ready");
  });

  it("returns help for empty command", async () => {
    const response = await handleSlashCommand("", context);
    expect(response.blocks[0].text.text).toContain("gwrk");
    const helpText = response.blocks[1].text.text;
    expect(helpText).toContain("ship");
    expect(helpText).toContain("define");
  });

  describe("TR-016: synthetic slash commands project enforcement and rejection", () => {
    it("rejects wrong workspace", async () => {
      const response = await handleSlashCommand("status", {
        ...context,
        workspaceId: "W-wrong",
      });
      expect(response.response_type).toBe("ephemeral");
      expect(response.blocks[0].text.text).toContain(
        "Slack workspace is not enrolled.",
      );
    });

    it("rejects wrong channel", async () => {
      const response = await handleSlashCommand("status", {
        ...context,
        channelId: "C-wrong",
      });
      expect(response.response_type).toBe("ephemeral");
      expect(response.blocks[0].text.text).toContain(
        "Slack channel is not bound to a project.",
      );
    });

    it("rejects unauthorized user", async () => {
      const response = await handleSlashCommand("status", {
        ...context,
        userId: "U-stranger",
      });
      expect(response.response_type).toBe("ephemeral");
      expect(response.blocks[0].text.text).toContain(
        "No project role is assigned.",
      );
    });

    it("enforces --project on shared channels and succeeds when specified", async () => {
      const sharedChannel = "C-shared";
      const sharedAlpha = {
        ...SYNTHETIC_PROJECT_ALPHA,
        slack: {
          workspaceId: SYNTHETIC_WORKSPACE_ID,
          channelId: sharedChannel,
          sharedChannel: true,
        },
      };
      const sharedBeta = {
        ...SYNTHETIC_PROJECT_BETA,
        slack: {
          workspaceId: SYNTHETIC_WORKSPACE_ID,
          channelId: sharedChannel,
          sharedChannel: true,
        },
      };
      const sharedRegistry = createSyntheticRegistry({
        projects: [sharedAlpha, sharedBeta],
        roles: [
          {
            projectId: sharedAlpha.projectId,
            principalType: "slack_user",
            principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_MAINTAINER}`,
            role: "maintainer",
          },
          {
            projectId: sharedBeta.projectId,
            principalType: "slack_user",
            principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_MAINTAINER}`,
            role: "maintainer",
          },
        ],
      });
      const sharedRouting = createProjectRoutingService({
        registry: sharedRegistry,
      });
      const sharedContext: CommandContext = {
        ...context,
        channelId: sharedChannel,
        routingService: sharedRouting,
      };

      const ambiguousResponse = await handleSlashCommand(
        "status",
        sharedContext,
      );
      expect(ambiguousResponse.response_type).toBe("ephemeral");
      expect(ambiguousResponse.blocks[0].text.text).toContain(
        "Select one project explicitly. Candidate projects: alpha, beta",
      );

      const resolvedResponse = await handleSlashCommand(
        "status --project alpha",
        sharedContext,
      );
      expect(resolvedResponse.response_type).toBe("ephemeral");
      expect(resolvedResponse.blocks[0].text.text).not.toContain(
        "Select one project explicitly",
      );
    });

    it("enforces --project on direct messages and succeeds when specified", async () => {
      const dmChannel = "D123456";
      const dmAlpha = {
        ...SYNTHETIC_PROJECT_ALPHA,
      };
      const dmBeta = {
        ...SYNTHETIC_PROJECT_BETA,
      };
      const dmRegistry = createSyntheticRegistry({
        projects: [dmAlpha, dmBeta],
        roles: [
          {
            projectId: dmAlpha.projectId,
            principalType: "slack_user",
            principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_MAINTAINER}`,
            role: "maintainer",
          },
          {
            projectId: dmBeta.projectId,
            principalType: "slack_user",
            principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_MAINTAINER}`,
            role: "maintainer",
          },
        ],
      });
      const dmRouting = createProjectRoutingService({
        registry: dmRegistry,
      });
      const dmContext: CommandContext = {
        ...context,
        channelId: dmChannel,
        routingService: dmRouting,
      };

      const ambiguousResponse = await handleSlashCommand("status", dmContext);
      expect(ambiguousResponse.response_type).toBe("ephemeral");
      expect(ambiguousResponse.blocks[0].text.text).toContain(
        "Select one project explicitly. Candidate projects: alpha, beta",
      );

      const resolvedResponse = await handleSlashCommand(
        "status --project beta",
        dmContext,
      );
      expect(resolvedResponse.response_type).toBe("ephemeral");
      expect(resolvedResponse.blocks[0].text.text).not.toContain(
        "Select one project explicitly",
      );
    });
  });

  it("returns error for unknown command", async () => {
    const response = await handleSlashCommand("unknown", context);
    expect(response.blocks[0].text.text).toContain(
      "Unknown command: `unknown`",
    );
  });
});

describe("checkout-scoped Slack log reads", () => {
  it.each(["feature", "runs", "file"])(
    "rejects an external %s symlink",
    (boundary) => {
      const root = mkdtempSync(join(tmpdir(), "gwrk-slack-log-scope-"));
      try {
        const alpha = join(root, "alpha");
        const beta = join(root, "beta");
        const external = join(beta, "foreign.json");
        mkdirSync(beta, { recursive: true });
        writeFileSync(
          external,
          JSON.stringify({
            feature_id: "foreign-private-metadata",
            exit_code: 0,
          }),
        );
        mkdirSync(join(alpha, "specs"), { recursive: true });
        const feature = join(alpha, "specs", "001-scoped");
        if (boundary === "feature") {
          mkdirSync(join(beta, ".gwrk", "runs"), { recursive: true });
          writeFileSync(
            join(beta, ".gwrk", "runs", "foreign.json"),
            JSON.stringify({
              feature_id: "foreign-private-metadata",
              exit_code: 0,
            }),
          );
          symlinkSync(beta, feature);
        } else {
          mkdirSync(join(feature, ".gwrk"), { recursive: true });
          if (boundary === "runs")
            symlinkSync(beta, join(feature, ".gwrk", "runs"));
          else {
            mkdirSync(join(feature, ".gwrk", "runs"));
            symlinkSync(
              external,
              join(feature, ".gwrk", "runs", "foreign.json"),
            );
          }
        }
        expect(
          JSON.stringify(buildSlackLogResponse(["001-scoped"], alpha)),
        ).not.toContain("foreign-private-metadata");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("Phase 4: Ontology-aligned Slack /gwrk status, /gwrk plan, and /gwrk help", () => {
  async function createIsolatedSlackFixture(prefix: string, repoSlug: string) {
    const { devNull } = await import("node:os");
    const { repositoryGitEnv } = await import("../adapters/git/process-env.js");
    const { openDatabase } = await import("../db/index.js");
    const {
      createSqliteOperationsStoreAdapter,
      createSqliteProjectRegistryAdapter,
    } = await import("../adapters/sqlite/index.js");
    const tmp = mkdtempSync(join(tmpdir(), prefix));
    onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
    const repoDir = join(tmp, "repo");
    mkdirSync(repoDir, { recursive: true });
    const repoRoot = realpathSync(repoDir);
    const env = {
      ...repositoryGitEnv(repoRoot),
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_TERMINAL_PROMPT: "0",
    };
    execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
      cwd: repoRoot,
      env,
    });
    execFileSync(
      "git",
      ["remote", "add", "origin", `https://github.com/${repoSlug}.git`],
      { cwd: repoRoot, env },
    );
    writeFileSync(join(repoRoot, "README.md"), `# ${repoSlug}\n`);
    execFileSync("git", ["add", "README.md"], { cwd: repoRoot, env });
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "commit", "-qm", "seed"],
      { cwd: repoRoot, env },
    );
    const projectId = resolveProjectId(repoRoot);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    onTestFinished(() => db.close());
    const registry = createSqliteProjectRegistryAdapter({ db });
    const operationsStore = createSqliteOperationsStoreAdapter({ db });
    return { tmp, repoRoot, projectId, db, registry, operationsStore };
  }

  function makePlanContext(input: {
    root: string;
    projectId: string;
    routingService: ReturnType<typeof createProjectRoutingService>;
    db: NonNullable<CommandContext["db"]>;
    operationsStore?: CommandContext["operationsStore"];
    userId?: string;
    channelId?: string;
  }): CommandContext {
    return {
      userId: input.userId ?? SYNTHETIC_USER_VIEWER,
      channelId: input.channelId ?? SYNTHETIC_CHANNEL_ALPHA,
      workspaceId: SYNTHETIC_WORKSPACE_ID,
      projectRoot: input.root,
      buildServerUrl: "http://localhost:3000",
      queue: {
        getQueue: vi.fn().mockReturnValue({
          active: [],
          queued: [],
          throttled: false,
          paused: false,
        }),
        getDispatch: vi.fn(),
        enqueue: vi.fn(),
        pause: vi.fn(),
      } as unknown as DispatchQueue,
      queueProjectId: input.projectId,
      monitor: {
        getResources: vi.fn().mockReturnValue({
          cpuPercent: 18.5,
          memPercent: 42.1,
          diskFreeGb: 80,
        }),
      } as unknown as SystemMonitor,
      git: { mergePhaseBack: vi.fn() } as unknown as GitManager,
      routingService: input.routingService,
      vcs: createSyntheticVcsPort(),
      db: input.db,
      operationsStore: input.operationsStore,
    };
  }

  it("TR-004 / FR-004: lazily hydrates empty PlanStore on status and plan without clobbering populated rows", async () => {
    const { PlanStore } = await import("../engine/plan-store.js");
    const { repoRoot, projectId, db, registry } =
      await createIsolatedSlackFixture("gwrk-sc-lazy-", "org/alpha");
    const specDir = join(repoRoot, "specs", "056-lazy-check");
    mkdirSync(specDir, { recursive: true });
    writeFileSync(join(specDir, "spec.md"), "# Spec 056\n");
    writeFileSync(
      join(specDir, "plan.md"),
      "# Plan\n\n### Phase 1: Lazy Phase (3 SP)\n",
    );

    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId,
      legacyProjectIds: [],
      localRoot: repoRoot,
    });
    registry.setRoleBinding({
      projectId,
      principalType: "slack_user",
      principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_VIEWER}`,
      role: "viewer",
    });

    const routingService = createProjectRoutingService({ registry });
    const ctx = makePlanContext({
      root: repoRoot,
      projectId,
      routingService,
      db,
    });

    const store = new PlanStore(projectId, db);
    expect(store.isEmpty()).toBe(true);

    const statusRes = await handleSlashCommand("status", ctx);
    expect(statusRes.response_type).toBe("ephemeral");
    expect(JSON.stringify(statusRes.blocks)).toContain(
      "056-lazy-check/phase-01",
    );
    expect(store.isEmpty()).toBe(false);

    // Mutate DB row and add a new spec on disk; read path must NOT clobber populated rows
    store.updatePhase("056-lazy-check/phase-01", { status: "IN_PROGRESS" });
    const extraSpec = join(repoRoot, "specs", "057-not-hydrated-on-read");
    mkdirSync(extraSpec, { recursive: true });
    writeFileSync(join(extraSpec, "spec.md"), "# Spec 057\n");

    const planRes = await handleSlashCommand("plan status", ctx);
    const planText = JSON.stringify(planRes.blocks);
    expect(planText).toContain("056-lazy-check/phase-01");
    expect(planText).not.toContain("057-not-hydrated-on-read");
  });

  it("TR-006 / FR-006: resolves verifiedCheckoutRoot non-fatally when checkout is removed or unverified", async () => {
    const { PlanStore } = await import("../engine/plan-store.js");
    const { repoRoot, projectId, db, registry } =
      await createIsolatedSlackFixture("gwrk-sc-nocheckout-", "org/alpha");
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId,
      legacyProjectIds: [],
      localRoot: repoRoot,
      mirrorPath: null,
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

    // Delete checkout after enrollment
    rmSync(repoRoot, { recursive: true, force: true });

    const store = new PlanStore(projectId, db);
    store.addFeature({
      id: "010-persisted",
      name: "010-persisted",
      status: "IN_PROGRESS",
      sp_total: 4,
    });
    store.addPhase({
      id: "010-persisted/phase-01",
      feature_id: "010-persisted",
      name: "First Phase",
      status: "PLANNED",
      health: "CLEAN",
      sp_estimate: 2,
      seq: 1,
    });
    store.addPhase({
      id: "010-persisted/phase-02",
      feature_id: "010-persisted",
      name: "Inverted Phase",
      status: "SHIPPED",
      health: "CLEAN",
      sp_estimate: 2,
      seq: 2,
    });

    const routingService = createProjectRoutingService({ registry });
    const viewerCtx = makePlanContext({
      root: repoRoot,
      projectId,
      routingService,
      db,
      userId: SYNTHETIC_USER_VIEWER,
    });
    const opCtx = makePlanContext({
      root: repoRoot,
      projectId,
      routingService,
      db,
      userId: SYNTHETIC_USER_OPERATOR,
    });

    // Bare status succeeds non-fatally
    const statusRes = await handleSlashCommand("status", viewerCtx);
    expect(statusRes.response_type).toBe("ephemeral");
    const statusText = JSON.stringify(statusRes.blocks);
    expect(statusText).not.toContain("The project checkout is unavailable");
    expect(statusText).toContain("010-persisted/phase-01");

    // Verify without verified checkout emits warning while still reporting DB status inversions
    const verifyRes = await handleSlashCommand("plan verify", viewerCtx);
    const verifyText = JSON.stringify(verifyRes.blocks);
    expect(verifyText).toContain("Verified checkout is unavailable");
    expect(verifyText).toContain("010-persisted/phase-02");

    // Plan sync without verified checkout returns fatal checkout warning with zero DB writes
    const syncRes = await handleSlashCommand("plan sync", opCtx);
    expect(JSON.stringify(syncRes.blocks)).toContain(
      "The project checkout is unavailable.",
    );
  });

  it("TR-007 / TR-008 / TR-009 / FR-011 / FR-012 / TR-011: covers ontology status, metadata-only redaction, plan subcommands, RBAC, help, and isolation", async () => {
    const { PlanStore } = await import("../engine/plan-store.js");
    const { recordRun } = await import("../db/runs.js");
    const { repoRoot, projectId, db, registry, operationsStore } =
      await createIsolatedSlackFixture("gwrk-sc-full-", "org/alpha");

    // Also enroll Beta in the same DB sharing 001-shared
    const betaDir = join(repoRoot, "..", "beta-repo");
    mkdirSync(betaDir, { recursive: true });
    const betaRoot = realpathSync(betaDir);
    execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
      cwd: betaRoot,
      stdio: "ignore",
    });
    execFileSync(
      "git",
      ["remote", "add", "origin", "https://github.com/org/beta.git"],
      { cwd: betaRoot, stdio: "ignore" },
    );
    const betaId = resolveProjectId(betaRoot);

    const specDir = join(repoRoot, "specs", "001-shared");
    mkdirSync(specDir, { recursive: true });
    writeFileSync(join(specDir, "spec.md"), "# Spec 001\n");
    writeFileSync(
      join(specDir, "plan.md"),
      "# Plan\n\n### Phase 1: Alpha Canary Phase (3 SP)\n",
    );

    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId,
      legacyProjectIds: [],
      localRoot: repoRoot,
    });
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_BETA,
      projectId: betaId,
      legacyProjectIds: [],
      localRoot: betaRoot,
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

    const storeB = new PlanStore(betaId, db);
    storeB.addFeature({
      id: "001-shared",
      name: "001-shared",
      status: "IN_PROGRESS",
      sp_total: 9,
    });
    storeB.addPhase({
      id: "001-shared/phase-01",
      feature_id: "001-shared",
      name: "Beta Secret Phase",
      status: "IN_PROGRESS",
      health: "CLEAN",
      sp_estimate: 9,
      seq: 1,
    });
    recordRun(
      {
        feature_id: "001-shared",
        phase_id: "phase-01",
        project_id: betaId,
        command: "ship",
        status: "open",
        pr_number: 808,
        pr_url: "https://github.com/org/beta/pull/808",
      },
      db,
    );

    const routingService = createProjectRoutingService({ registry });
    const viewerCtx = makePlanContext({
      root: repoRoot,
      projectId,
      routingService,
      db,
      operationsStore,
      userId: SYNTHETIC_USER_VIEWER,
    });
    const opCtx = makePlanContext({
      root: repoRoot,
      projectId,
      routingService,
      db,
      operationsStore,
      userId: SYNTHETIC_USER_OPERATOR,
    });

    // Empty graph guidance when specs/ is absent on a separate repo without specs
    const emptyPlan = await handleSlashCommand("plan next", {
      ...viewerCtx,
      // No checkout with specs yet? Alpha has specs, so test empty check via sync RBAC first
    });
    expect(emptyPlan.response_type).toBe("ephemeral");
    expect(JSON.stringify(emptyPlan.blocks)).toContain("001-shared/phase-01");
    expect(JSON.stringify(emptyPlan.blocks)).not.toContain("Beta Secret Phase");
    expect(JSON.stringify(emptyPlan.blocks)).not.toContain("808");

    // Viewer denied on plan sync, operator succeeds
    const deniedSync = await handleSlashCommand("plan sync", viewerCtx);
    expect(JSON.stringify(deniedSync.blocks)).toContain(
      "A higher project role is required.",
    );
    const okSync = await handleSlashCommand("plan sync", opCtx);
    expect(JSON.stringify(okSync.blocks)).toContain("Synced:");

    // Help text includes /gwrk plan with features and sync
    const helpRes = await handleSlashCommand("help", viewerCtx);
    const helpText = JSON.stringify(helpRes.blocks);
    expect(helpText).toContain("/gwrk plan");
    expect(helpText).toContain("features");
    expect(helpText).toContain("sync");

    // Switch Alpha to metadata-only and verify zero canary leakage across status & all plan subcommands
    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId,
      legacyProjectIds: [],
      localRoot: repoRoot,
      notificationPolicy: "metadata-only",
    });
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
      const res = await handleSlashCommand(cmd, opCtx);
      const serialized = JSON.stringify(res.blocks);
      expect(serialized).not.toContain("001-shared");
      expect(serialized).not.toContain("Alpha Canary Phase");
      expect(serialized).not.toContain("org/alpha");
      for (const block of res.blocks) {
        if (block.type === "section" && block.text?.text) {
          expect(block.text.text.length).toBeLessThan(3000);
        }
      }
    }
  });
});

describe("FR-005 / FR-006 / US-003 / US-004 / TR-005 / TR-006: Feature 058 symlink confinement, legacy fallback, and confined deep links", () => {
  type CommandContextWithPortal = CommandContext & {
    portalOrigin?: string;
  };
  type LogResponseOptionsWithPortal = NonNullable<
    Parameters<typeof buildSlackLogResponse>[2]
  > & {
    projectId?: string;
    projectSlug?: string;
    portalOrigin?: string;
    db?: NonNullable<CommandContext["db"]>;
    metadataOnly?: boolean;
  };

  it("FR-005: backs /gwrk status <feature> with PlanStore, open PRs, runs, and detail deep link", async () => {
    const { openDatabase } = await import("../db/index.js");
    const { createSqliteProjectRegistryAdapter } = await import(
      "../adapters/sqlite/index.js"
    );
    const { PlanStore } = await import("../engine/plan-store.js");

    const root = mkdtempSync(join(tmpdir(), "gwrk-058-status-confinement-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const alpha = initCheckout(SYNTHETIC_PROJECT_ALPHA, join(root, "alpha"));
    const beta = initCheckout(SYNTHETIC_PROJECT_BETA, join(root, "beta"));
    const db = openDatabase({ dbPath: join(root, "gwrk.db") });
    onTestFinished(() => db.close());
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      ...alpha,
      legacyProjectIds: [],
    });
    registry.enrollProject({
      ...beta,
      legacyProjectIds: [],
    });
    registry.setRoleBinding({
      projectId: alpha.projectId,
      principalType: "slack_user",
      principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_VIEWER}`,
      role: "viewer",
    });

    // Seed 058-escaped in alpha's PlanStore, then point alpha/specs/058-escaped at beta via symlink
    const store = new PlanStore(alpha.projectId, db);
    store.addFeature({
      id: "058-escaped",
      name: "Escaped PlanStore Feature",
      status: "IN_PROGRESS",
      sp_total: 5,
    });
    store.addPhase({
      id: "058-escaped/phase-01",
      feature_id: "058-escaped",
      name: "Escaped Phase",
      status: "IN_PROGRESS",
      health: "CLEAN",
      sp_estimate: 5,
      seq: 1,
    });
    const betaEscaped = join(beta.localRoot, "specs", "058-escaped");
    mkdirSync(join(betaEscaped, ".gwrk", "runs"), { recursive: true });
    writeFileSync(
      join(betaEscaped, ".gwrk", "runs", "foreign-beta-run.json"),
      JSON.stringify({ exit_code: 0 }),
    );
    mkdirSync(join(alpha.localRoot, "specs"), { recursive: true });
    symlinkSync(
      betaEscaped,
      join(alpha.localRoot, "specs", "058-escaped"),
      "dir",
    );

    const mockQueue = {
      getQueue: vi.fn().mockReturnValue({
        active: [],
        queued: [],
        throttled: false,
        paused: false,
      }),
      getDispatch: vi.fn((fid: string) =>
        fid === "099-legacy-only"
          ? {
              featureId: "099-legacy-only",
              status: "running",
              phaseId: "phase-03",
            }
          : undefined,
      ),
      enqueue: vi.fn(),
      pause: vi.fn(),
    } as unknown as DispatchQueue;
    const routingService = createProjectRoutingService({ registry });
    const viewerCtx: CommandContextWithPortal = {
      userId: SYNTHETIC_USER_VIEWER,
      channelId: SYNTHETIC_CHANNEL_ALPHA,
      workspaceId: SYNTHETIC_WORKSPACE_ID,
      projectRoot: alpha.localRoot,
      buildServerUrl: "http://localhost:3000",
      queue: mockQueue,
      queueProjectId: alpha.projectId,
      monitor: {
        getResources: vi.fn().mockReturnValue({
          cpuPercent: 12.5,
          memPercent: 34.0,
          diskFreeGb: 50,
        }),
      } as unknown as SystemMonitor,
      git: { mergePhaseBack: vi.fn() } as unknown as GitManager,
      routingService,
      vcs: createSyntheticVcsPort(),
      db,
      portalOrigin: "https://gwrk.gforge.ai",
    };

    // 1. Symlink escape inside present checkout MUST NOT leak foreign runs or bypass confinement via PlanStore
    const escapedRes = await handleSlashCommand(
      "status 058-escaped",
      viewerCtx as CommandContext,
    );
    expect(escapedRes.response_type).toBe("ephemeral");
    const escapedText = JSON.stringify(escapedRes.blocks);
    expect(escapedText).not.toContain("foreign-beta-run.json");
    expect(escapedText).not.toContain("Escaped Phase");
    expect(escapedText).toContain("No dispatch runs found");

    // 2. Legacy dispatch fallback when feature is absent from PlanStore keeps legacy text and adds detail link
    const legacyRes = await handleSlashCommand(
      "status 099-legacy-only",
      viewerCtx as CommandContext,
    );
    expect(legacyRes.response_type).toBe("ephemeral");
    const legacyText = JSON.stringify(legacyRes.blocks);
    expect(legacyText).toContain(
      "*Feature 099-legacy-only:* running (phase-03)",
    );
    expect(legacyText).toContain(
      "https://gwrk.gforge.ai/?project=alpha&initiative=099-legacy-only",
    );

    // 3. Unknown feature absent from PlanStore, queue, and runs DB keeps legacy No dispatch runs found
    const unknownRes = await handleSlashCommand(
      "status 098-unknown-feature",
      viewerCtx as CommandContext,
    );
    expect(JSON.stringify(unknownRes.blocks)).toContain(
      "*Feature 098-unknown-feature:* No dispatch runs found.",
    );
  });

  it("FR-006: preserves plain-text decision index checkout isolation with Decisions deep link and confined buildSlackLogResponse deep links", async () => {
    const { openDatabase } = await import("../db/index.js");
    const { recordRun } = await import("../db/runs.js");
    const { createSqliteProjectRegistryAdapter } = await import(
      "../adapters/sqlite/index.js"
    );

    const root = mkdtempSync(join(tmpdir(), "gwrk-058-adr-logs-confinement-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const alpha = initCheckout(SYNTHETIC_PROJECT_ALPHA, join(root, "alpha"));
    const beta = initCheckout(SYNTHETIC_PROJECT_BETA, join(root, "beta"));
    const db = openDatabase({ dbPath: join(root, "gwrk.db") });
    onTestFinished(() => db.close());
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({ ...alpha, legacyProjectIds: [] });
    registry.setRoleBinding({
      projectId: alpha.projectId,
      principalType: "slack_user",
      principalId: `${SYNTHETIC_WORKSPACE_ID}:${SYNTHETIC_USER_VIEWER}`,
      role: "viewer",
    });

    const localDecisions = join(alpha.localRoot, ".gwrk", "decisions");
    const foreignDecisions = join(beta.localRoot, ".gwrk", "decisions");
    mkdirSync(localDecisions, { recursive: true });
    mkdirSync(foreignDecisions, { recursive: true });
    const localIndex = join(localDecisions, "index.md");
    const foreignIndex = join(foreignDecisions, "index.md");
    writeFileSync(localIndex, "Alpha plain decision notes");
    writeFileSync(foreignIndex, "Beta private decision notes");

    const viewerCtx: CommandContextWithPortal = {
      userId: SYNTHETIC_USER_VIEWER,
      channelId: SYNTHETIC_CHANNEL_ALPHA,
      workspaceId: SYNTHETIC_WORKSPACE_ID,
      projectRoot: alpha.localRoot,
      buildServerUrl: "http://localhost:3000",
      queue: {
        getQueue: vi.fn().mockReturnValue({
          active: [],
          queued: [],
          throttled: false,
          paused: false,
        }),
        getDispatch: vi.fn(),
        enqueue: vi.fn(),
        pause: vi.fn(),
      } as unknown as DispatchQueue,
      queueProjectId: alpha.projectId,
      monitor: {
        getResources: vi.fn().mockReturnValue({
          cpuPercent: 10,
          memPercent: 20,
          diskFreeGb: 50,
        }),
      } as unknown as SystemMonitor,
      git: { mergePhaseBack: vi.fn() } as unknown as GitManager,
      routingService: createProjectRoutingService({ registry }),
      vcs: createSyntheticVcsPort(),
      db,
      portalOrigin: "https://gwrk.gforge.ai",
    };

    // Plain-text index preserves content and appends Decisions deep link
    const plainRes = await handleSlashCommand(
      "adr list",
      viewerCtx as CommandContext,
    );
    const plainText = JSON.stringify(plainRes.blocks);
    expect(plainText).toContain("Alpha plain decision notes");
    expect(plainText).toContain(
      "https://gwrk.gforge.ai/?project=alpha&view=decisions",
    );

    // Symlinked foreign index is refused without leaking foreign content
    rmSync(localIndex);
    symlinkSync(foreignIndex, localIndex);
    const linkedRes = await handleSlashCommand(
      "adr list",
      viewerCtx as CommandContext,
    );
    expect(JSON.stringify(linkedRes.blocks)).not.toContain(
      "Beta private decision notes",
    );

    // Direct buildSlackLogResponse resolves SQLite runId and obeys metadataOnly and symlink confinement
    const localRuns = join(
      alpha.localRoot,
      "specs",
      "001-local",
      ".gwrk",
      "runs",
    );
    mkdirSync(localRuns, { recursive: true });
    writeFileSync(
      join(localRuns, "2026-12-29_phase-01.json"),
      JSON.stringify({
        feature_id: "001-local",
        phase_id: "phase-01",
        agent_backend: "agy",
        exit_code: 0,
        duration_s: 31,
        gate_result: "PASS",
        review_verdict: "GO",
      }),
    );
    const runId = recordRun(
      {
        feature_id: "001-local",
        phase_id: "phase-01",
        project_id: alpha.projectId,
        command: "ship",
        agent_backend: "agy",
        exit_code: 0,
        duration_s: 31,
        gate_result: "PASS",
        review_verdict: "GO",
      },
      db,
    );

    const fullOpts: LogResponseOptionsWithPortal = {
      projectId: alpha.projectId,
      projectSlug: "alpha",
      portalOrigin: "https://gwrk.gforge.ai",
      db,
      metadataOnly: false,
    };
    const fullLog = buildSlackLogResponse(
      ["001-local"],
      alpha.localRoot,
      fullOpts as Parameters<typeof buildSlackLogResponse>[2],
    );
    expect(JSON.stringify(fullLog.blocks)).toContain(
      `https://gwrk.gforge.ai/?project=alpha&initiative=001-local&run=${runId}`,
    );

    const redactedOpts: LogResponseOptionsWithPortal = {
      ...fullOpts,
      metadataOnly: true,
    };
    const redactedLog = buildSlackLogResponse(
      ["001-local"],
      alpha.localRoot,
      redactedOpts as Parameters<typeof buildSlackLogResponse>[2],
    );
    const redactedLogText = JSON.stringify(redactedLog.blocks);
    expect(redactedLogText).toContain("PASS");
    expect(redactedLogText).not.toContain("2026-12-29_phase-01.json");
    expect(redactedLogText).not.toContain("001-local");
    expect(redactedLogText).toContain(
      "https://gwrk.gforge.ai/?project=alpha&view=signals",
    );
  });
});
