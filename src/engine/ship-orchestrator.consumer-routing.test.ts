/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { expect, it, vi } from "vitest";
import { ShipOrchestrator } from "./ship-orchestrator.js";
import { WorkflowRuntime } from "../plugins/workflow-runtime.js";

vi.mock("../plugins/workflow-runtime.js", () => ({
  WorkflowRuntime: vi.fn(() => ({ executeWorkflow: vi.fn().mockResolvedValue({ taskResult: { exitCode: 0, stdout: "GO", stderr: "" } }) })),
}));

it("dispatches implementation and review through distinct explicit WorkflowRuntime routes", async () => {
  const orchestrator = new ShipOrchestrator({
    cwd: "/synthetic", featureId: "001-fixture", phaseId: "phase-01",
    backend: "agy", explicitBackend: "agy", selectedModel: "flash",
    reviewBackend: "codex", explicitReviewBackend: "codex", reviewModel: "gpt-review",
    maxIterations: 2, ciTimeout: 1,
  });
  const invoke = orchestrator as unknown as { runNativeWorkflow: (workflow: string, input: string, type: "review" | "implement") => Promise<unknown> };
  await invoke.runNativeWorkflow("gwrk-build", "fixture", "implement");
  await invoke.runNativeWorkflow("review-code-cli", "fixture", "review");
  const instances = vi.mocked(WorkflowRuntime).mock.results;
  expect(instances[0].value.executeWorkflow.mock.calls[0][2]).toMatchObject({ agent: "agy", model: "flash", routeDefaults: { backend: "agy" } });
  expect(instances[1].value.executeWorkflow.mock.calls[0][2]).toMatchObject({ agent: "codex", model: "gpt-review", routeDefaults: { backend: "codex" } });
});

it("rejects a changed explicit route before invoking an agent", async () => {
  const executeWorkflow = vi.fn(async (_workflow, _input, options) => {
    await options.dispatcher({ agent: "agy", model: "flash" });
    return { taskResult: { exitCode: 0, stdout: "", stderr: "" } };
  });
  vi.mocked(WorkflowRuntime).mockImplementationOnce(() => ({ executeWorkflow }) as unknown as WorkflowRuntime);
  const orchestrator = new ShipOrchestrator({
    cwd: "/synthetic", featureId: "001-fixture", phaseId: "phase-01",
    backend: "agy", reviewBackend: "codex", explicitReviewBackend: "codex", reviewModel: "gpt-review",
    maxIterations: 2, ciTimeout: 1,
  });
  const invoke = orchestrator as unknown as { runNativeWorkflow: (workflow: string, input: string, type: "review") => Promise<unknown> };
  await expect(invoke.runNativeWorkflow("review-code-cli", "fixture", "review")).rejects.toThrow(/Refusing fallback/);
});
