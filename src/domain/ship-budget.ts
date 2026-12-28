/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

export interface MultiPhaseContinuationInput {
  phaseId: string;
  exitCode: number;
  errorType?: string;
  tokensUsedSoFar: number;
  maxTokens?: number;
}

export type MultiPhaseStopReason =
  | "token_budget_exceeded"
  | "quota_exhausted"
  | "phase_error";

export type MultiPhaseContinuationDecision =
  | { action: "continue" }
  | {
      action: "stop";
      reason: MultiPhaseStopReason;
      message: string;
    };

/**
 * Decide whether an uninterrupted multi-phase ship advances to the next phase (Spec 055).
 * Stops only on token budget exceeded, quota exhaustion, or unrecoverable phase error.
 */
export function evaluateMultiPhaseContinuation(
  input: MultiPhaseContinuationInput,
): MultiPhaseContinuationDecision {
  if (input.exitCode !== 0) {
    if (
      input.errorType === "quota_exceeded" ||
      input.errorType === "rate_limit"
    ) {
      return {
        action: "stop",
        reason: "quota_exhausted",
        message: `Stopped after ${input.phaseId}: agent quota exhausted.`,
      };
    }
    return {
      action: "stop",
      reason: "phase_error",
      message: `Stopped after ${input.phaseId}: phase failed with exit code ${input.exitCode}.`,
    };
  }

  if (
    input.maxTokens !== undefined &&
    input.maxTokens > 0 &&
    input.tokensUsedSoFar > input.maxTokens
  ) {
    return {
      action: "stop",
      reason: "token_budget_exceeded",
      message: `Stopped after ${input.phaseId}: token usage (${input.tokensUsedSoFar}) exceeded feature budget (${input.maxTokens}).`,
    };
  }

  return { action: "continue" };
}
