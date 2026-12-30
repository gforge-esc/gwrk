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
import { App } from "@slack/bolt";
import type { ActionsBlock, Button, SectionBlock } from "@slack/types";
import {
  type Mocked,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  SYNTHETIC_CHANNEL_ALPHA,
  SYNTHETIC_PROJECT_ALPHA,
  SYNTHETIC_USER_VIEWER,
  SYNTHETIC_WORKSPACE_ID,
  createSyntheticVcsPort,
} from "../../tests/helpers/synthetic-slack.js";
import { repositoryGitEnv } from "../adapters/git/process-env.js";
import { resolveProjectId } from "../adapters/git/project-id.js";
import { createSqliteProjectRegistryAdapter } from "../adapters/sqlite/index.js";
import { openDatabase } from "../db/index.js";
import { PlanStore } from "../engine/plan-store.js";
import type { GwrkConfig } from "../utils/config.js";
import type { DispatchQueue } from "./dispatch.js";
import type { GitManager } from "./git-manager.js";
import type { LifecycleMonitor } from "./lifecycle.js";
import type { SystemMonitor } from "./monitor.js";
import type { NetworkMonitor } from "./network.js";
import type { SandboxManager } from "./sandbox.js";
import { resetSlackApp, startSlackApp } from "./slack.js";

// Mock @slack/bolt
vi.mock("@slack/bolt", () => {
  const App = vi.fn().mockImplementation(() => ({
    command: vi.fn(),
    action: vi.fn(),
    event: vi.fn(),
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    client: {
      auth: {
        test: vi.fn().mockResolvedValue({ user_id: "U_TEST" }),
      },
    },
  }));
  return { App };
});

// Mock slack-client
vi.mock("../utils/slack-client.js", () => ({
  loadSlackConfig: vi.fn().mockReturnValue({
    botToken: "xoxb-test",
    appToken: "xapp-test",
  }),
}));

// Mock presenceManager
vi.mock("./slack-presence.js", () => ({
  presenceManager: {
    init: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(),
  },
}));

const tempDirs: string[] = [];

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

function findOpenPortalButton(blocks: unknown[]): Button | undefined {
  for (const block of blocks as Array<ActionsBlock | SectionBlock>) {
    if (block.type !== "actions") continue;
    for (const el of block.elements) {
      if (el.type === "button" && (el as Button).text?.text === "Open Portal") {
        return el as Button;
      }
    }
  }
  return undefined;
}

describe("slack-integration", () => {
  let mockQueue: Mocked<DispatchQueue>;
  let mockMonitor: Mocked<SystemMonitor>;
  let mockGit: Mocked<GitManager>;

  beforeEach(() => {
    resetSlackApp();
    vi.clearAllMocks();
    mockQueue = {} as unknown as Mocked<DispatchQueue>;
    mockMonitor = {} as unknown as Mocked<SystemMonitor>;
    mockGit = {} as unknown as Mocked<GitManager>;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts the Slack app and registers handlers", async () => {
    await startSlackApp({
      queue: mockQueue,
      monitor: mockMonitor,
      sandbox: {} as unknown as Mocked<SandboxManager>,
      lifecycle: {
        getStatus: () => "ready",
      } as unknown as Mocked<LifecycleMonitor>,
      network: {
        getStatus: () => "online",
      } as unknown as Mocked<NetworkMonitor>,
      git: mockGit,
      projectRoot: "/tmp",
      config: {
        server: { port: 18790, host: "localhost" },
        project: { slack: { channelId: "C_TEST" } },
      } as unknown as GwrkConfig,
    });

    const mockAppInstance = vi.mocked(App).mock.results[0].value;
    expect(mockAppInstance.command).toHaveBeenCalledWith(
      "/gwrk",
      expect.any(Function),
    );
    expect(mockAppInstance.action).toHaveBeenCalledWith(
      "merge_pr",
      expect.any(Function),
    );
    expect(mockAppInstance.event).toHaveBeenCalledWith(
      "reaction_added",
      expect.any(Function),
    );
    expect(mockAppInstance.start).toHaveBeenCalled();
  });

  describe.skip("FR-004 / FR-007 / TR-007: startSlackApp portalOrigin and db wiring", () => {
    function createWiringFixture() {
      const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-wiring-"));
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
      const store = new PlanStore(projectId, db);
      store.addFeature({
        id: "058-wired-initiative",
        name: "058-wired-initiative",
        status: "IN_PROGRESS",
        sp_total: 5,
      });
      store.addPhase({
        id: "058-wired-initiative/phase-01",
        feature_id: "058-wired-initiative",
        name: "Wired Phase",
        status: "IN_PROGRESS",
        health: "CLEAN",
        sp_estimate: 5,
        seq: 1,
      });
      const queue = {
        getQueue: vi.fn().mockReturnValue({
          active: [],
          queued: [],
          throttled: false,
          paused: false,
        }),
        getQueueDepth: vi.fn().mockReturnValue(0),
        getActiveCount: vi.fn().mockReturnValue(0),
        getCompletedCount: vi.fn().mockReturnValue(0),
        getFailedCount: vi.fn().mockReturnValue(0),
        getDispatch: vi.fn(),
        enqueue: vi.fn(),
        pause: vi.fn(),
      } as unknown as DispatchQueue;
      const monitor = {
        getResources: vi.fn().mockReturnValue({
          cpuPercent: 11,
          memPercent: 22,
          diskFreeGb: 40,
        }),
      } as unknown as SystemMonitor;
      const sandbox = {
        listSandboxes: vi.fn().mockResolvedValue([]),
      } as unknown as SandboxManager;
      return { tmp, repo, projectId, db, registry, queue, monitor, sandbox };
    }

    it("FR-004 / FR-007: resolves portalOrigin from config.server.auth.publicOrigin and forwards portalOrigin and db to slash commands and App Home", async () => {
      const { repo, db, registry, queue, monitor, sandbox } =
        createWiringFixture();

      try {
        await startSlackApp({
          queue,
          monitor,
          sandbox,
          lifecycle: {
            getStatus: () => "ready",
          } as unknown as LifecycleMonitor,
          network: {
            getStatus: () => "online",
          } as unknown as NetworkMonitor,
          git: mockGit,
          projectRoot: repo,
          registry,
          vcs: createSyntheticVcsPort(),
          db,
          config: {
            server: {
              port: 18790,
              host: "localhost",
              auth: { publicOrigin: "https://gwrk.gforge.ai" },
            },
            project: { slack: { channelId: SYNTHETIC_CHANNEL_ALPHA } },
          } as unknown as GwrkConfig,
        });

        const mockAppInstance = vi.mocked(App).mock.results[0].value;
        const commandCall = mockAppInstance.command.mock.calls.find(
          (c: unknown[]) => c[0] === "/gwrk",
        );
        expect(commandCall).toBeDefined();
        const respond = vi.fn();
        await commandCall[1]({
          command: {
            text: "plan features",
            user_id: SYNTHETIC_USER_VIEWER,
            channel_id: SYNTHETIC_CHANNEL_ALPHA,
            team_id: SYNTHETIC_WORKSPACE_ID,
          },
          ack: vi.fn(),
          respond,
          client: { chat: { postEphemeral: vi.fn() } },
        });
        expect(respond).toHaveBeenCalledOnce();
        const cmdPayload = JSON.stringify(respond.mock.calls[0][0].blocks);
        expect(cmdPayload).toContain("058-wired-initiative");
        expect(cmdPayload).toContain(
          "https://gwrk.gforge.ai/?project=alpha&view=initiatives&stage=open",
        );

        const homeCall = mockAppInstance.event.mock.calls.find(
          (c: unknown[]) => c[0] === "app_home_opened",
        );
        expect(homeCall).toBeDefined();
        const publish = vi.fn();
        await homeCall[1]({
          event: {
            type: "app_home_opened",
            tab: "home",
            user: SYNTHETIC_USER_VIEWER,
          },
          body: { team_id: SYNTHETIC_WORKSPACE_ID },
          context: {},
          client: { views: { publish } },
          logger: { error: vi.fn() },
        });
        expect(publish).toHaveBeenCalledOnce();
        const homeBlocks = publish.mock.calls[0][0].view.blocks;
        expect(JSON.stringify(homeBlocks)).toContain("058-wired-initiative");
        const openBtn = findOpenPortalButton(homeBlocks);
        expect(openBtn?.url).toBe(
          "https://gwrk.gforge.ai/?project=alpha&view=overview",
        );
      } finally {
        db.close();
      }
    });

    it("FR-004 / FR-007: falls back to GWRK_AUTH_PUBLIC_ORIGIN env and respects explicit deps.portalOrigin override", async () => {
      const { repo, db, registry, queue, monitor, sandbox } =
        createWiringFixture();

      try {
        // 1. Env fallback when deps.portalOrigin and config.server.auth.publicOrigin are unset
        vi.stubEnv("GWRK_AUTH_PUBLIC_ORIGIN", "https://env.gforge.ai");
        await startSlackApp({
          queue,
          monitor,
          sandbox,
          lifecycle: {
            getStatus: () => "ready",
          } as unknown as LifecycleMonitor,
          network: {
            getStatus: () => "online",
          } as unknown as NetworkMonitor,
          git: mockGit,
          projectRoot: repo,
          registry,
          vcs: createSyntheticVcsPort(),
          db,
          config: {
            server: { port: 18790, host: "localhost" },
            project: { slack: { channelId: SYNTHETIC_CHANNEL_ALPHA } },
          } as unknown as GwrkConfig,
        });

        const envApp = vi.mocked(App).mock.results[0].value;
        const envCmdCall = envApp.command.mock.calls.find(
          (c: unknown[]) => c[0] === "/gwrk",
        );
        const envRespond = vi.fn();
        await envCmdCall[1]({
          command: {
            text: "plan features",
            user_id: SYNTHETIC_USER_VIEWER,
            channel_id: SYNTHETIC_CHANNEL_ALPHA,
            team_id: SYNTHETIC_WORKSPACE_ID,
          },
          ack: vi.fn(),
          respond: envRespond,
          client: { chat: { postEphemeral: vi.fn() } },
        });
        expect(JSON.stringify(envRespond.mock.calls[0][0].blocks)).toContain(
          "https://env.gforge.ai/?project=alpha&view=initiatives&stage=open",
        );

        // 2. Explicit deps.portalOrigin takes precedence over config.server.auth.publicOrigin and env
        resetSlackApp();
        vi.clearAllMocks();
        await startSlackApp({
          queue,
          monitor,
          sandbox,
          lifecycle: {
            getStatus: () => "ready",
          } as unknown as LifecycleMonitor,
          network: {
            getStatus: () => "online",
          } as unknown as NetworkMonitor,
          git: mockGit,
          projectRoot: repo,
          registry,
          vcs: createSyntheticVcsPort(),
          db,
          portalOrigin: "https://override.gforge.ai",
          config: {
            server: {
              port: 18790,
              host: "localhost",
              auth: { publicOrigin: "https://config.gforge.ai" },
            },
            project: { slack: { channelId: SYNTHETIC_CHANNEL_ALPHA } },
          } as unknown as GwrkConfig,
        } as unknown as Parameters<typeof startSlackApp>[0]);

        const overrideApp = vi.mocked(App).mock.results[0].value;
        const overrideHomeCall = overrideApp.event.mock.calls.find(
          (c: unknown[]) => c[0] === "app_home_opened",
        );
        const overridePublish = vi.fn();
        await overrideHomeCall[1]({
          event: {
            type: "app_home_opened",
            tab: "home",
            user: SYNTHETIC_USER_VIEWER,
          },
          body: { team_id: SYNTHETIC_WORKSPACE_ID },
          context: {},
          client: { views: { publish: overridePublish } },
          logger: { error: vi.fn() },
        });
        const overrideBtn = findOpenPortalButton(
          overridePublish.mock.calls[0][0].view.blocks,
        );
        expect(overrideBtn?.url).toBe(
          "https://override.gforge.ai/?project=alpha&view=overview",
        );
      } finally {
        db.close();
      }
    });
  });
});
