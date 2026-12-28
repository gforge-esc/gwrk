/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it, vi } from "vitest";
import { ShipOrchestrator } from "./ship-orchestrator.js";

describe("ShipOrchestrator baseline diagnostics (Issue #305)", () => {
  it("logs up to 10 failing files and warns on module-resolution dominance", async () => {
    const logged: string[] = [];
    const outputScope = await import("../adapters/cli/output-scope.js");
    const spy = vi
      .spyOn(outputScope, "logCliOutput")
      .mockImplementation((line: string) => {
        logged.push(line);
      });

    const orch = new ShipOrchestrator({
      cwd: "/tmp/nonexistent",
      featureId: "001-daybook",
      phaseId: "phase-01",
      backend: "claude",
      maxIterations: 1,
      ciTimeout: 5,
    });

    const failing = Array.from({ length: 12 }, (_, i) => ({
      file: `packages/app/mod-${i}.test.ts`,
      name: `suite ${i}`,
      message: "Cannot find package '@daybook/core'",
    }));

    const intern = orch as unknown as {
      getPhaseTestFiles: () => Promise<string[]>;
      runTestSuite: (
        files?: string[],
      ) => Promise<{
        failCount: number;
        testsRun: number;
        passed: number;
        output: string;
        failures: typeof failing;
      }>;
      captureTestBaseline: () => Promise<void>;
    };

    vi.spyOn(intern, "getPhaseTestFiles").mockResolvedValue([
      "packages/app/one.test.ts",
    ]);
    vi.spyOn(intern, "runTestSuite").mockImplementation(async (files) => {
      if (files && files.length > 0) {
        return {
          failCount: 0,
          testsRun: 1,
          passed: 1,
          output: "",
          failures: [],
        };
      }
      return {
        failCount: 12,
        testsRun: 100,
        passed: 88,
        output: "",
        failures: failing,
      };
    });

    await intern.captureTestBaseline();
    spy.mockRestore();

    const joined = logged.join("\n");
    expect(joined).toContain("failing files (first 10):");
    expect(joined).toContain("packages/app/mod-0.test.ts");
    expect(joined).toContain("packages/app/mod-9.test.ts");
    expect(joined).not.toContain("packages/app/mod-10.test.ts");
    expect(joined).toMatch(/module-resolution errors/i);
  });
});
