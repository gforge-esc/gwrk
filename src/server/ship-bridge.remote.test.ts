/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runWithOutputScope } from "../adapters/cli/output-scope.js";
import type { ShipOrchestrator } from "../engine/ship-orchestrator.js";
import { ShipBridge } from "./ship-bridge.js";
import { notifySlack } from "./slack-notify.js";

vi.mock("./slack-notify.js", () => ({
  notifySlack: vi.fn().mockResolvedValue(undefined),
}));

const CANARY_TOKEN =
  "gwrk_v1.cred_bridge_01.ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmno_0";

describe.skip("FR-010: routes remote run reports and notifications through RemoteServerClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("TR-010 US-007 reports ship lifecycle runs and alerts through remoteClient without calling notifySlack", async () => {
    const emitter = new EventEmitter() as EventEmitter & {
      getResult?: () => {
        prNumber?: number;
        prUrl?: string;
        usage?: {
          inputTokens?: number;
          outputTokens?: number;
          costUsd?: number;
        };
      };
    };
    emitter.getResult = () => ({
      prNumber: 321,
      prUrl: "https://github.com/org/alpha/pull/321",
      usage: { inputTokens: 1200, outputTokens: 400, costUsd: 0.18 },
    });

    const remoteClient = {
      reportRun: vi.fn().mockResolvedValue({
        ok: true as const,
        runId: 501,
        projectId: "proj-alpha",
      }),
      notify: vi.fn().mockResolvedValue({ ok: true as const }),
    };

    const bridge = new ShipBridge(
      emitter as unknown as ShipOrchestrator,
      "/tmp",
      {
        remoteClient,
        projectId: "proj-alpha",
        deviceId: "laptop-mac",
        hostname: "gonzo-mbp",
      },
    );

    emitter.emit("ship:start", {
      runId: "local-1",
      featureId: "057-remote",
      phaseId: "phase-04",
      backend: "agy",
    });
    await bridge.flush();

    expect(remoteClient.reportRun).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-alpha",
        featureId: "057-remote",
        phaseId: "phase-04",
        command: "ship",
        status: "running",
        deviceId: "laptop-mac",
        hostname: "gonzo-mbp",
      }),
    );

    emitter.emit("ship:complete", {
      runId: "local-1",
      featureId: "057-remote",
      phaseId: "phase-04",
    });
    await bridge.flush();

    expect(remoteClient.reportRun).toHaveBeenLastCalledWith(
      expect.objectContaining({
        runId: 501,
        featureId: "057-remote",
        phaseId: "phase-04",
        status: "completed",
        exitCode: 0,
        prNumber: 321,
        prUrl: "https://github.com/org/alpha/pull/321",
      }),
    );
    expect(remoteClient.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "review_ready",
        projectId: "proj-alpha",
        feature: "057-remote",
        phase: "phase-04",
        prNumber: 321,
      }),
    );

    emitter.emit("ship:failed", {
      runId: "local-1",
      featureId: "057-remote",
      phaseId: "phase-04",
      error: "gate failed",
    });
    emitter.emit("ship:blocked", {
      runId: "local-1",
      featureId: "057-remote",
      phaseId: "phase-04",
      reason: "max iterations",
    });
    emitter.emit("define:spec:ready", {
      featureId: "057-remote",
      specPath: "specs/057-remote/spec.md",
    });
    emitter.emit("define:plan:ready", {
      featureId: "057-remote",
      planPath: "specs/057-remote/plan.md",
      phaseCount: 5,
    });
    await bridge.flush();

    expect(remoteClient.notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: "phase_fail", feature: "057-remote" }),
    );
    expect(remoteClient.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "define_spec_ready",
        feature: "057-remote",
      }),
    );
    expect(remoteClient.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "define_plan_ready",
        feature: "057-remote",
        phaseCount: 5,
      }),
    );
    expect(notifySlack).not.toHaveBeenCalled();
  });

  it("TR-010 US-007 warns with redacted error text on remote failure without throwing", async () => {
    const emitter = new EventEmitter();
    const remoteClient = {
      reportRun: vi
        .fn()
        .mockRejectedValue(new Error(`Remote 503 with Bearer ${CANARY_TOKEN}`)),
      notify: vi
        .fn()
        .mockRejectedValue(new Error(`Notify 401 with ${CANARY_TOKEN}`)),
    };

    let stderr = "";
    await runWithOutputScope(
      {
        agentMode: false,
        stderr: (chunk) => {
          stderr += chunk;
        },
      },
      async () => {
        const bridge = new ShipBridge(
          emitter as unknown as ShipOrchestrator,
          "/tmp",
          { remoteClient, projectId: "proj-alpha" },
        );
        emitter.emit("ship:failed", {
          runId: "local-2",
          featureId: "057-remote",
          phaseId: "phase-04",
          error: "boom",
        });
        await expect(bridge.flush()).resolves.toBeUndefined();
      },
    );

    expect(stderr.length).toBeGreaterThan(0);
    expect(stderr).not.toContain(CANARY_TOKEN);
    expect(notifySlack).not.toHaveBeenCalled();
  });

  it("TR-010 US-007 preserves local notifySlack behavior when remoteClient is omitted", async () => {
    const emitter = new EventEmitter();
    const bridge = new ShipBridge(
      emitter as unknown as ShipOrchestrator,
      "/tmp",
    );
    emitter.emit("ship:failed", {
      runId: "local-3",
      featureId: "057-remote",
      phaseId: "phase-04",
      error: "local error",
    });
    await bridge.flush();
    expect(notifySlack).toHaveBeenCalledTimes(1);
  });
});
