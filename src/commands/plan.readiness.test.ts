/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";

const state = vi.hoisted(() => ({ features: [] as any[], ready: [] as any[] }));
vi.mock("../engine/plan-store.js", () => ({
  PlanStore: vi.fn().mockImplementation(() => ({
    isEmpty: () => false,
    getSolver: async () => ({ getReadyQueue: () => state.ready }),
    getPlanStatus: () => ({ features: state.features, edges: [] }),
  })),
}));
vi.mock("../utils/project-id.js", () => ({ resolveProjectId: () => "synthetic-project" }));
import { createPlanCommand } from "./plan.js";

describe("plan next completion evidence", () => {
  let output: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    state.ready = [];
    state.features = [];
    output = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => { output.mockRestore(); process.exitCode = 0; });
  async function next() {
    await new Command().addCommand(createPlanCommand()).parseAsync(["node", "test", "plan", "next"]);
    return output.mock.calls.flat().join("\n");
  }
  it("reports a zero-phase feature as needing a plan", async () => {
    state.features = [{ id: "011-probe", status: "SPECIFIED", phases: [] }];
    const text = await next();
    expect(text).not.toContain("All build plan items complete");
    expect(text).toContain("011-probe");
    expect(text).toMatch(/no phases|needs a plan/);
  });
  it("requires phase evidence even when a feature status says done", async () => {
    state.features = [{ id: "011-probe", status: "DONE", phases: [] }];
    expect(await next()).not.toContain("All build plan items complete");
  });
  it("reports unfinished blocked phases without claiming completion", async () => {
    state.features = [{ id: "011-probe", status: "PLANNED", phases: [{ status: "PLANNED" }] }];
    expect(await next()).toContain("No dependency-ready work");
  });
  it("reports completion only when every feature and phase is terminal", async () => {
    state.features = [{ id: "011-probe", status: "DONE", phases: [{ status: "VERIFIED" }] }];
    expect(await next()).toContain("All build plan items complete");
  });
});
