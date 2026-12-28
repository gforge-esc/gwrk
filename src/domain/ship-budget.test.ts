/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import { evaluateMultiPhaseContinuation } from "./ship-budget.js";

describe("evaluateMultiPhaseContinuation (055 FR-001)", () => {
  it("continues across phases without pausing when exitCode is 0 and within budget", () => {
    expect(
      evaluateMultiPhaseContinuation({
        phaseId: "phase-01",
        exitCode: 0,
        tokensUsedSoFar: 40_000,
        maxTokens: 200_000,
      }),
    ).toEqual({ action: "continue" });
  });

  it("stops on per-feature token budget exceeded", () => {
    const decision = evaluateMultiPhaseContinuation({
      phaseId: "phase-02",
      exitCode: 0,
      tokensUsedSoFar: 250_000,
      maxTokens: 200_000,
    });
    expect(decision.action).toBe("stop");
    if (decision.action === "stop") {
      expect(decision.reason).toBe("token_budget_exceeded");
      expect(decision.message).toContain("250000");
    }
  });

  it("stops on quota exhaustion or non-zero phase error", () => {
    expect(
      evaluateMultiPhaseContinuation({
        phaseId: "phase-02",
        exitCode: 1,
        errorType: "quota_exceeded",
        tokensUsedSoFar: 10_000,
      }),
    ).toMatchObject({ action: "stop", reason: "quota_exhausted" });

    expect(
      evaluateMultiPhaseContinuation({
        phaseId: "phase-02",
        exitCode: 1,
        tokensUsedSoFar: 10_000,
      }),
    ).toMatchObject({ action: "stop", reason: "phase_error" });
  });
});
