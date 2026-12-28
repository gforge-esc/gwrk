/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import { analyzeTestBaseline } from "./test-baseline.js";

describe("analyzeTestBaseline (Issue #305)", () => {
  it("extracts at least the first 10 unique failing files from failures and output", () => {
    const failures = Array.from({ length: 12 }, (_, i) => ({
      file: `src/mod-${i}.test.ts`,
      name: `case ${i}`,
      message: `Cannot find package '@daybook/core'`,
    }));
    const analysis = analyzeTestBaseline({
      failCount: 12,
      failures,
      output: "",
    });
    expect(analysis.sampleFiles).toHaveLength(10);
    expect(analysis.sampleFiles[0]).toBe("src/mod-0.test.ts");
    expect(analysis.sampleFiles[9]).toBe("src/mod-9.test.ts");
  });

  it("parses failing file paths from raw output when structured failures omit them", () => {
    const output = [
      " FAIL  packages/a/foo.test.ts > breaks",
      " FAIL  packages/b/bar.test.ts > also breaks",
      "Error: Cannot find module '@daybook/core'",
    ].join("\n");
    const analysis = analyzeTestBaseline({
      failCount: 2,
      failures: [],
      output,
    });
    expect(analysis.sampleFiles).toEqual([
      "packages/a/foo.test.ts",
      "packages/b/bar.test.ts",
    ]);
  });

  it("warns when module-resolution errors dominate the baseline", () => {
    const analysis = analyzeTestBaseline({
      failCount: 5,
      failures: [
        {
          file: "a.test.ts",
          name: "t1",
          message: "Cannot find package '@daybook/core'",
        },
        {
          file: "b.test.ts",
          name: "t2",
          message: "Cannot find module './missing'",
        },
        {
          file: "c.test.ts",
          name: "t3",
          message: "ERR_MODULE_NOT_FOUND: foo",
        },
      ],
      output: "",
    });
    expect(analysis.moduleResolutionCount).toBe(3);
    expect(analysis.warnings.some((w) => /module-resolution/i.test(w))).toBe(
      true,
    );
  });

  it("warns when baseline failures exceed the last green trunk count or spike above 10", () => {
    const aboveGreen = analyzeTestBaseline({
      failCount: 4,
      failures: [],
      output: "",
      lastGreenFailures: 0,
    });
    expect(aboveGreen.warnings.some((w) => /last green|trunk/i.test(w))).toBe(
      true,
    );

    const spiked = analyzeTestBaseline({
      failCount: 15,
      failures: [],
      output: "",
    });
    expect(spiked.warnings.some((w) => /15/.test(w))).toBe(true);
  });
});
