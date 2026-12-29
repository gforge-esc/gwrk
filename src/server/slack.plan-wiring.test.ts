/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SYNTHETIC_CHANNEL_ALPHA,
  SYNTHETIC_PROJECT_ALPHA,
  SYNTHETIC_ROLES,
  SYNTHETIC_USER_MAINTAINER,
  SYNTHETIC_WORKSPACE_ID,
} from "../../tests/helpers/synthetic-slack.js";
import { repositoryGitEnv } from "../adapters/git/process-env.js";
import { resolveProjectId } from "../adapters/git/project-id.js";
import {
  createSqliteOperationsStoreAdapter,
  createSqliteProjectRegistryAdapter,
} from "../adapters/sqlite/index.js";
import { openDatabase } from "../db/index.js";
import { PlanStore } from "../engine/plan-store.js";
import type { GwrkConfig } from "../utils/config.js";
import * as slackClient from "../utils/slack-client.js";
import type { DispatchQueue } from "./dispatch.js";
import type { GitManager } from "./git-manager.js";
import type { LifecycleMonitor } from "./lifecycle.js";
import type { SystemMonitor } from "./monitor.js";
import type { NetworkMonitor } from "./network.js";
import type { SandboxManager } from "./sandbox.js";
import {
  getSlackApp,
  resetSlackApp,
  startSlackApp,
  stopSlackApp,
} from "./slack.js";

vi.mock("@slack/bolt", () => {
  const mockApp = {
    start: vi.fn().mockResolvedValue({}),
    stop: vi.fn().mockResolvedValue({}),
    command: vi.fn(),
    event: vi.fn(),
    action: vi.fn(),
    client: {
      auth: {
        test: vi
          .fn()
          .mockResolvedValue({ team: "test-team", user_id: "U_TEST" }),
      },
    },
  };
  return { App: vi.fn(() => mockApp) };
});

vi.mock("../utils/slack-client.js", () => ({
  loadSlackConfig: vi.fn(),
}));

vi.mock("./slack-actions.js", () => ({
  registerSlackActions: vi.fn().mockResolvedValue({}),
}));

vi.mock("./slack-home.js", () => ({
  registerSlackHomeHandler: vi.fn().mockResolvedValue({}),
}));

vi.mock("./slack-presence.js", () => ({
  presenceManager: {
    init: vi.fn().mockResolvedValue({}),
    stop: vi.fn(),
  },
}));

const tempDirs: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  resetSlackApp();
});

afterEach(async () => {
  await stopSlackApp();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("FR-007 / FR-013 / TR-012: startSlackApp forwards db and operationsStore", () => {
  it("passes shared db and operationsStore into slash command execution", async () => {
    vi.mocked(slackClient.loadSlackConfig).mockReturnValue({
      botToken: "xoxb-test",
      appToken: "xapp-test",
    });

    const tmp = mkdtempSync(join(tmpdir(), "gwrk-slack-db-wire-"));
    tempDirs.push(tmp);
    const repoRoot = realpathSync(
      mkdirSync(join(tmp, "alpha"), { recursive: true }) ?? join(tmp, "alpha"),
    );
    const env = {
      ...repositoryGitEnv(repoRoot),
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    execFileSync("git", ["init", "--quiet"], { cwd: repoRoot, env });
    execFileSync(
      "git",
      ["remote", "add", "origin", "https://github.com/org/alpha.git"],
      { cwd: repoRoot, env },
    );

    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    const operationsStore = createSqliteOperationsStoreAdapter({ db });
    const projectId = resolveProjectId(repoRoot);

    registry.enrollProject({
      ...SYNTHETIC_PROJECT_ALPHA,
      projectId,
      repoSlug: "org/alpha",
      legacyProjectIds: [],
      localRoot: repoRoot,
    });
    for (const role of SYNTHETIC_ROLES) {
      if (role.projectId === SYNTHETIC_PROJECT_ALPHA.projectId) {
        registry.setRoleBinding({ ...role, projectId });
      }
    }
    operationsStore.saveHarvestCursor({
      projectId,
      lastPolledAt: "2026-12-29T10:22:00.000Z",
      lastTerminalAt: "2026-12-29T10:11:00.000Z",
      lastPrNumber: 88,
      lastError: null,
    });

    const store = new PlanStore(projectId, db);
    store.addFeature({
      id: "056-slack-wired",
      name: "056-slack-wired",
      status: "DEFINED",
      sp_total: 3,
    });
    store.addPhase({
      id: "056-slack-wired/phase-01",
      feature_id: "056-slack-wired",
      name: "Wired Slack Phase",
      status: "PLANNED",
      health: "CLEAN",
      sp_estimate: 3,
      seq: 1,
    });

    try {
      await startSlackApp({
        queue: {
          enqueue: vi.fn(),
          getQueue: vi.fn(() => ({
            active: [],
            queued: [],
            throttled: false,
            paused: false,
          })),
          getDispatch: vi.fn(),
          pause: vi.fn(),
        } as unknown as DispatchQueue,
        monitor: {
          getResources: vi.fn(() => ({
            cpuPercent: 15,
            memPercent: 30,
            diskFreeGb: 90,
          })),
        } as unknown as SystemMonitor,
        sandbox: { checkDocker: vi.fn() } as unknown as SandboxManager,
        lifecycle: {
          getStatus: vi.fn(() => "ready"),
        } as unknown as LifecycleMonitor,
        network: {
          getStatus: vi.fn(() => "online"),
        } as unknown as NetworkMonitor,
        git: { projectRoot: repoRoot } as unknown as GitManager,
        projectRoot: repoRoot,
        config: {
          server: { host: "localhost", port: 3000 },
        } as unknown as GwrkConfig,
        registry,
        db,
        operationsStore,
      } as Parameters<typeof startSlackApp>[0] & {
        db: typeof db;
        operationsStore: typeof operationsStore;
      });

      const handler = vi.mocked(getSlackApp()!.command).mock.calls[0][1];
      const respond = vi.fn();
      await handler({
        command: {
          command: "/gwrk",
          text: "status",
          channel_id: SYNTHETIC_CHANNEL_ALPHA,
          user_id: SYNTHETIC_USER_MAINTAINER,
          team_id: SYNTHETIC_WORKSPACE_ID,
        },
        ack: vi.fn(),
        respond,
        client: { chat: { postEphemeral: vi.fn() } },
      } as Parameters<typeof handler>[0]);

      expect(respond).toHaveBeenCalledOnce();
      const serializedStatus = JSON.stringify(respond.mock.calls[0][0]);
      expect(serializedStatus).toContain("056-slack-wired/phase-01");
      expect(serializedStatus).toContain("2026-12-29T10:22:00.000Z");

      respond.mockClear();
      await handler({
        command: {
          command: "/gwrk",
          text: "plan next",
          channel_id: SYNTHETIC_CHANNEL_ALPHA,
          user_id: SYNTHETIC_USER_MAINTAINER,
          team_id: SYNTHETIC_WORKSPACE_ID,
        },
        ack: vi.fn(),
        respond,
        client: { chat: { postEphemeral: vi.fn() } },
      } as Parameters<typeof handler>[0]);

      expect(respond).toHaveBeenCalledOnce();
      expect(JSON.stringify(respond.mock.calls[0][0])).toContain(
        "056-slack-wired/phase-01",
      );
    } finally {
      db.close();
    }
  });
});
