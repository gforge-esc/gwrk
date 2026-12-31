/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * @phase 1
 */

import { describe, expect, it } from "vitest";
import {
  TestGenerationValidationError,
  extractPlanTestFiles,
  formatPhaseContractContext,
  formatTestGenerationRepairPrompt,
  mergePhaseRowsIntoGapMatrix,
  validateTestGenerationIntents,
} from "./test-generation.js";

interface TestIntent {
  action: string;
  filePath?: string;
  content?: string;
}

interface TestGenerationValidationContext {
  existingFiles?: ReadonlySet<string>;
  fileExists?: (relPath: string) => boolean;
  requirePhaseContracts?: boolean;
}

const validateWithContext = validateTestGenerationIntents as (
  intents: readonly TestIntent[],
  featureId: string,
  testExtension: string,
  context?: TestGenerationValidationContext,
) => string[];

const FEATURE_ID = "059-fixture";
const MATRIX_PATH = `specs/${FEATURE_ID}/gap-matrix.md`;

function buildGapMatrix(
  rows: readonly {
    ac: string;
    criterion: string;
    testType: string;
    testFile: string;
    testExists: string;
    gate?: string;
    phase?: string;
  }[],
  includePhaseColumn = true,
): string {
  const header = includePhaseColumn
    ? "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |"
    : "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |";
  const sep = includePhaseColumn
    ? "|---|---|---|---|---|---|---|"
    : "|---|---|---|---|---|---|";
  const body = rows.map((row) => {
    const base = `| ${row.ac} | ${row.criterion} | ${row.testType} | ${row.testFile} | ${row.testExists} | ${row.gate ?? ""} |`;
    return includePhaseColumn ? `${base} ${row.phase ?? ""} |` : base;
  });
  return [header, sep, ...body].join("\n");
}

describe("FR-002: accepts polyglot test files via isPolyglotTestFile without primary suffix rejection", () => {
  it("TR-002 / US-002: accepts tests/portal/test_link_integrity.py in a TypeScript repository with .test.ts primary suffix", () => {
    const intents: TestIntent[] = [
      {
        action: "WRITE_FILE",
        filePath: "tests/portal/test_link_integrity.py",
        content: [
          "# @phase 1",
          "def test_link_integrity():",
          "    assert True",
        ].join("\n"),
      },
      {
        action: "WRITE_FILE",
        filePath: MATRIX_PATH,
        content: buildGapMatrix([
          {
            ac: "FR-002",
            criterion: "Portal link integrity",
            testType: "unit",
            testFile: "tests/portal/test_link_integrity.py",
            testExists: "yes",
            phase: "phase-01",
          },
        ]),
      },
    ];

    const paths = validateTestGenerationIntents(
      intents,
      FEATURE_ID,
      ".test.ts",
    );
    expect(paths).toEqual(["tests/portal/test_link_integrity.py", MATRIX_PATH]);
  });

  it("TR-002 / US-002: accepts Go _test.go and Rust tests/*.rs polyglot test files under .test.ts primary suffix", () => {
    const intents: TestIntent[] = [
      {
        action: "WRITE_FILE",
        filePath: "cmd/runner/status_test.go",
        content: "// @phase 1\npackage runner\n",
      },
      {
        action: "WRITE_FILE",
        filePath: "tests/integration.rs",
        content: "// @phase 1\n#[test]\nfn checks_contract() {}\n",
      },
      {
        action: "WRITE_FILE",
        filePath: MATRIX_PATH,
        content: buildGapMatrix([
          {
            ac: "FR-002",
            criterion: "Go test file",
            testType: "unit",
            testFile: "cmd/runner/status_test.go",
            testExists: "yes",
            phase: "phase-01",
          },
          {
            ac: "TR-002",
            criterion: "Rust integration test",
            testType: "integration",
            testFile: "tests/integration.rs",
            testExists: "yes",
            phase: "phase-01",
          },
        ]),
      },
    ];

    const paths = validateTestGenerationIntents(
      intents,
      FEATURE_ID,
      ".test.ts",
    );
    expect(paths).toEqual([
      "cmd/runner/status_test.go",
      "tests/integration.rs",
      MATRIX_PATH,
    ]);
  });

  it("TR-002 / US-002: rejects non-test Python and TypeScript source files", () => {
    const matrix = buildGapMatrix([
      {
        ac: "FR-002",
        criterion: "Source file rejection",
        testType: "unit",
        testFile: "scripts/build_portal.py",
        testExists: "yes",
        phase: "phase-01",
      },
    ]);

    expect(() =>
      validateTestGenerationIntents(
        [
          {
            action: "WRITE_FILE",
            filePath: "scripts/build_portal.py",
            content: "# @phase 1\nprint('not a test')\n",
          },
          { action: "WRITE_FILE", filePath: MATRIX_PATH, content: matrix },
        ],
        FEATURE_ID,
        ".test.ts",
      ),
    ).toThrow(/scripts\/build_portal\.py|test/i);

    expect(() =>
      validateTestGenerationIntents(
        [
          {
            action: "WRITE_FILE",
            filePath: "src/domain/helper.ts",
            content: "/** @phase 1 */\nexport const x = 1;\n",
          },
          { action: "WRITE_FILE", filePath: MATRIX_PATH, content: matrix },
        ],
        FEATURE_ID,
        ".test.ts",
      ),
    ).toThrow(/src\/domain\/helper\.ts|test/i);
  });

  it("TR-002 / US-002: rejects traversal paths, reserved directories, duplicates, empty content, and missing gap-matrix.md", () => {
    const validMatrix = buildGapMatrix(
      [
        {
          ac: "FR-002",
          criterion: "Valid test",
          testType: "unit",
          testFile: "src/domain/a.test.ts",
          testExists: "yes",
        },
      ],
      false,
    );

    const invalidBatches: TestIntent[][] = [
      [
        { action: "WRITE_FILE", filePath: "../escape.test.ts", content: "x" },
        { action: "WRITE_FILE", filePath: MATRIX_PATH, content: validMatrix },
      ],
      [
        {
          action: "WRITE_FILE",
          filePath: ".git/hooks/evil.test.ts",
          content: "x",
        },
        { action: "WRITE_FILE", filePath: MATRIX_PATH, content: validMatrix },
      ],
      [
        {
          action: "WRITE_FILE",
          filePath: ".gwrk/evil.test.ts",
          content: "x",
        },
        { action: "WRITE_FILE", filePath: MATRIX_PATH, content: validMatrix },
      ],
      [
        {
          action: "WRITE_FILE",
          filePath: "node_modules/pkg/a.test.ts",
          content: "x",
        },
        { action: "WRITE_FILE", filePath: MATRIX_PATH, content: validMatrix },
      ],
      [
        {
          action: "WRITE_FILE",
          filePath: "src/domain/a.test.ts",
          content: "x",
        },
        {
          action: "WRITE_FILE",
          filePath: "src/domain/a.test.ts",
          content: "y",
        },
        { action: "WRITE_FILE", filePath: MATRIX_PATH, content: validMatrix },
      ],
      [
        {
          action: "WRITE_FILE",
          filePath: "src/domain/a.test.ts",
          content: "   \n  ",
        },
        { action: "WRITE_FILE", filePath: MATRIX_PATH, content: validMatrix },
      ],
      [{ action: "WRITE_FILE", filePath: MATRIX_PATH, content: validMatrix }],
      [
        {
          action: "WRITE_FILE",
          filePath: "src/domain/a.test.ts",
          content: "x",
        },
      ],
    ];

    for (const batch of invalidBatches) {
      expect(() =>
        validateTestGenerationIntents(batch, FEATURE_ID, ".test.ts"),
      ).toThrow();
    }
  });
});

describe("FR-004: rejects missing phase tags and static future-phase imports at the exit gate", () => {
  it("TR-004 / US-003: rejects test files missing @phase N tag when gap-matrix has Phase column or requirePhaseContracts is true", () => {
    const intents: TestIntent[] = [
      {
        action: "WRITE_FILE",
        filePath: "src/domain/sample.test.ts",
        content:
          'import { expect, it } from "vitest";\nit("FR-001", () => expect(1).toBe(2));\n',
      },
      {
        action: "WRITE_FILE",
        filePath: MATRIX_PATH,
        content: buildGapMatrix([
          {
            ac: "FR-001",
            criterion: "Missing phase tag",
            testType: "unit",
            testFile: "src/domain/sample.test.ts",
            testExists: "yes",
            phase: "phase-01",
          },
        ]),
      },
    ];

    expect(() =>
      validateWithContext(intents, FEATURE_ID, ".test.ts", {
        requirePhaseContracts: true,
      }),
    ).toThrow(
      /src\/domain\/sample\.test\.ts.*@phase\s*0?1|@phase\s*0?1.*src\/domain\/sample\.test\.ts/i,
    );

    expect(() =>
      validateTestGenerationIntents(intents, FEATURE_ID, ".test.ts"),
    ).toThrow(/@phase/i);
  });

  it("TR-004 / US-003: rejects mismatched @phase tags and accepts both @phase N and @phase 0N", () => {
    const matrix = buildGapMatrix([
      {
        ac: "FR-001",
        criterion: "Phase 1 contract",
        testType: "unit",
        testFile: "src/domain/sample.test.ts",
        testExists: "yes",
        phase: "phase-01",
      },
    ]);

    expect(() =>
      validateWithContext(
        [
          {
            action: "WRITE_FILE",
            filePath: "src/domain/sample.test.ts",
            content: "/** @phase 2 */\nexport const ok = true;\n",
          },
          { action: "WRITE_FILE", filePath: MATRIX_PATH, content: matrix },
        ],
        FEATURE_ID,
        ".test.ts",
        { requirePhaseContracts: true },
      ),
    ).toThrow(/src\/domain\/sample\.test\.ts|@phase\s*0?1/i);

    expect(
      validateWithContext(
        [
          {
            action: "WRITE_FILE",
            filePath: "src/domain/sample.test.ts",
            content: "/** @phase 01 */\nexport const ok = true;\n",
          },
          { action: "WRITE_FILE", filePath: MATRIX_PATH, content: matrix },
        ],
        FEATURE_ID,
        ".test.ts",
        { requirePhaseContracts: true },
      ),
    ).toEqual(["src/domain/sample.test.ts", MATRIX_PATH]);
  });

  it("TR-004 / US-003: rejects Phase > 1 test files lacking a skip wrapper and accepts supported multi-language skip markers", () => {
    const matrix = buildGapMatrix([
      {
        ac: "FR-006",
        criterion: "Phase 2 contract",
        testType: "unit",
        testFile: "src/domain/future.test.ts",
        testExists: "yes",
        phase: "phase-02",
      },
    ]);

    expect(() =>
      validateWithContext(
        [
          {
            action: "WRITE_FILE",
            filePath: "src/domain/future.test.ts",
            content: [
              "/** @phase 2 */",
              'import { describe, expect, it } from "vitest";',
              'describe("FR-006", () => { it("runs unskipped", () => expect(true).toBe(true)); });',
            ].join("\n"),
          },
          { action: "WRITE_FILE", filePath: MATRIX_PATH, content: matrix },
        ],
        FEATURE_ID,
        ".test.ts",
        { requirePhaseContracts: true },
      ),
    ).toThrow(/src\/domain\/future\.test\.ts|skip/i);

    const polyglotSkippedIntents: TestIntent[] = [
      {
        action: "WRITE_FILE",
        filePath: "src/domain/future.test.ts",
        content: [
          "/** @phase 2 */",
          'import { describe, expect, it } from "vitest";',
          'describe.skip("FR-006", () => { it("waits for activation", () => expect(true).toBe(true)); });',
        ].join("\n"),
      },
      {
        action: "WRITE_FILE",
        filePath: "tests/portal/test_future.py",
        content: [
          "# @phase 2",
          "import pytest",
          '@pytest.mark.skip(reason="phase 2")',
          "def test_future():",
          "    assert True",
        ].join("\n"),
      },
      {
        action: "WRITE_FILE",
        filePath: "tests/future.rs",
        content: "// @phase 2\n#[ignore]\n#[test]\nfn future() {}\n",
      },
      {
        action: "WRITE_FILE",
        filePath: "cmd/future_test.go",
        content:
          "// @phase 2\npackage cmd\nfunc TestFuture(t *testing.T) { t.Skip() }\n",
      },
      {
        action: "WRITE_FILE",
        filePath: MATRIX_PATH,
        content: buildGapMatrix([
          {
            ac: "FR-006",
            criterion: "TS future test",
            testType: "unit",
            testFile: "src/domain/future.test.ts",
            testExists: "yes",
            phase: "phase-02",
          },
          {
            ac: "FR-007",
            criterion: "Py future test",
            testType: "unit",
            testFile: "tests/portal/test_future.py",
            testExists: "yes",
            phase: "phase-02",
          },
          {
            ac: "FR-008",
            criterion: "Rust future test",
            testType: "unit",
            testFile: "tests/future.rs",
            testExists: "yes",
            phase: "phase-02",
          },
          {
            ac: "TR-006",
            criterion: "Go future test",
            testType: "unit",
            testFile: "cmd/future_test.go",
            testExists: "yes",
            phase: "phase-02",
          },
        ]),
      },
    ];

    expect(
      validateWithContext(polyglotSkippedIntents, FEATURE_ID, ".test.ts", {
        requirePhaseContracts: true,
      }),
    ).toHaveLength(5);
  });

  it("TR-004 / US-003: rejects Phase > 1 static top-level relative imports targeting uncreated modules and suggests await import", () => {
    const intents: TestIntent[] = [
      {
        action: "WRITE_FILE",
        filePath: "src/domain/gap-matrix.test.ts",
        content: [
          "/** @phase 2 */",
          'import { describe, expect, it } from "vitest";',
          'import { parseGapMatrixMarkdown } from "./gap-matrix.js";',
          'describe.skip("FR-006", () => {',
          '  it("parses markdown", () => expect(parseGapMatrixMarkdown).toBeDefined());',
          "});",
        ].join("\n"),
      },
      {
        action: "WRITE_FILE",
        filePath: MATRIX_PATH,
        content: buildGapMatrix([
          {
            ac: "FR-006",
            criterion: "Pure gap-matrix parser",
            testType: "unit",
            testFile: "src/domain/gap-matrix.test.ts",
            testExists: "yes",
            phase: "phase-02",
          },
        ]),
      },
    ];

    expect(() =>
      validateWithContext(intents, FEATURE_ID, ".test.ts", {
        existingFiles: new Set(["src/domain/existing.ts"]),
        requirePhaseContracts: true,
      }),
    ).toThrow(/await import/i);

    expect(() =>
      validateWithContext(intents, FEATURE_ID, ".test.ts", {
        fileExists: (relPath) => relPath === "src/domain/existing.ts",
        requirePhaseContracts: true,
      }),
    ).toThrow(/\.\/gap-matrix\.js/);
  });

  it("TR-004 / US-003: accepts Phase > 1 dynamic await imports, static imports of existing modules, and package imports", () => {
    const intents: TestIntent[] = [
      {
        action: "WRITE_FILE",
        filePath: "src/domain/gap-matrix.test.ts",
        content: [
          "/** @phase 2 */",
          'import path from "node:path";',
          'import { describe, expect, it } from "vitest";',
          'import { existingHelper } from "./existing.js";',
          'describe.skip("FR-006", () => {',
          '  it("loads dynamically", async () => {',
          '    const mod = await import("./gap-matrix.js");',
          "    expect(path.basename).toBeDefined();",
          "    expect(existingHelper).toBeDefined();",
          "    expect(mod).toBeDefined();",
          "  });",
          "});",
        ].join("\n"),
      },
      {
        action: "WRITE_FILE",
        filePath: MATRIX_PATH,
        content: buildGapMatrix([
          {
            ac: "FR-006",
            criterion: "Pure gap-matrix parser",
            testType: "unit",
            testFile: "src/domain/gap-matrix.test.ts",
            testExists: "yes",
            phase: "phase-02",
          },
        ]),
      },
    ];

    expect(
      validateWithContext(intents, FEATURE_ID, ".test.ts", {
        existingFiles: new Set(["src/domain/existing.ts"]),
        requirePhaseContracts: true,
      }),
    ).toEqual(["src/domain/gap-matrix.test.ts", MATRIX_PATH]);
  });

  it("TR-004 / US-003: rejects malformed Phase values, empty AC values, and phase labels in Gate column", () => {
    const testFileIntent: TestIntent = {
      action: "WRITE_FILE",
      filePath: "src/domain/sample.test.ts",
      content: "/** @phase 1 */\nexport const ok = true;\n",
    };

    expect(() =>
      validateWithContext(
        [
          testFileIntent,
          {
            action: "WRITE_FILE",
            filePath: MATRIX_PATH,
            content: buildGapMatrix([
              {
                ac: "FR-004",
                criterion: "Bad phase value",
                testType: "unit",
                testFile: "src/domain/sample.test.ts",
                testExists: "yes",
                phase: "next-sprint",
              },
            ]),
          },
        ],
        FEATURE_ID,
        ".test.ts",
        { requirePhaseContracts: true },
      ),
    ).toThrow(/next-sprint|phase/i);

    expect(() =>
      validateWithContext(
        [
          testFileIntent,
          {
            action: "WRITE_FILE",
            filePath: MATRIX_PATH,
            content: buildGapMatrix([
              {
                ac: "",
                criterion: "Missing AC",
                testType: "unit",
                testFile: "src/domain/sample.test.ts",
                testExists: "yes",
                phase: "phase-01",
              },
            ]),
          },
        ],
        FEATURE_ID,
        ".test.ts",
        { requirePhaseContracts: true },
      ),
    ).toThrow(/AC/i);

    expect(() =>
      validateWithContext(
        [
          testFileIntent,
          {
            action: "WRITE_FILE",
            filePath: MATRIX_PATH,
            content: buildGapMatrix([
              {
                ac: "FR-004",
                criterion: "Phase in gate",
                testType: "unit",
                testFile: "src/domain/sample.test.ts",
                testExists: "yes",
                gate: "phase-01",
                phase: "phase-01",
              },
            ]),
          },
        ],
        FEATURE_ID,
        ".test.ts",
        { requirePhaseContracts: true },
      ),
    ).toThrow(/phase label|gate/i);
  });

  it("TR-004 / US-003: preserves legacy callers when context is omitted and gap-matrix omits Phase column", () => {
    const intents: TestIntent[] = [
      {
        action: "WRITE_FILE",
        filePath: "src/domain/legacy.test.ts",
        content: 'test("legacy", () => expect(1).toBe(1));',
      },
      {
        action: "WRITE_FILE",
        filePath: MATRIX_PATH,
        content: buildGapMatrix(
          [
            {
              ac: "FR-001",
              criterion: "Legacy behavior",
              testType: "unit",
              testFile: "src/domain/legacy.test.ts",
              testExists: "yes",
            },
          ],
          false,
        ),
      },
    ];

    expect(
      validateTestGenerationIntents(intents, FEATURE_ID, ".test.ts"),
    ).toEqual(["src/domain/legacy.test.ts", MATRIX_PATH]);
  });
});

describe("Issue #363: plan test target extraction, phase contract grounding, and multi-error validation", () => {
  it("extractPlanTestFiles collects declared test paths from Files, Test Strategy, and Done When blocks while ignoring sources and specs", () => {
    const phaseSection = [
      "### Phase 55: Role Rates",
      "",
      "#### Files",
      "- `packages/core/src/readings/role-rates.ts` (NEW: role rate math)",
      "- `packages/core/src/readings/weekly-multiplier.test.ts` (MODIFY: add phase 55 cases)",
      "- `specs/002-core-domain/contracts/rates.md` (MODIFY: docs)",
      "",
      "#### Test Strategy",
      "| ID | Type | Target | Assertion |",
      "|---|---|---|---|",
      "| TR-055 | unit | `packages/core/src/readings/range.test.ts` | range rates |",
      "",
      "#### Done When",
      "```bash",
      "pnpm vitest run packages/core/src/readings/weekly-multiplier.test.ts packages/core/src/readings/range.test.ts packages/core/src/readings/team-week.test.ts",
      "```",
    ].join("\n");

    expect(extractPlanTestFiles(phaseSection, ".test.ts")).toEqual([
      "packages/core/src/readings/weekly-multiplier.test.ts",
      "packages/core/src/readings/range.test.ts",
      "packages/core/src/readings/team-week.test.ts",
    ]);
  });

  it("extractPlanTestFiles preserves polyglot test files and drops traversal and reserved paths", () => {
    const phaseSection = [
      "- `tests/portal/test_links.py` (NEW)",
      "- `cmd/app/run_test.go` (NEW)",
      "- `../escape.test.ts` (BAD)",
      "- `.gwrk/internal.test.ts` (BAD)",
      "- `src/not-a-test.ts` (SOURCE)",
    ].join("\n");

    expect(extractPlanTestFiles(phaseSection, ".test.ts")).toEqual([
      "tests/portal/test_links.py",
      "cmd/app/run_test.go",
    ]);
  });

  it("formatPhaseContractContext states mandatory skip rule for Phase > 1 and active rule for Phase 1", () => {
    const phase55 = formatPhaseContractContext({
      featureId: "002-core-domain",
      phaseNumber: 55,
      planTestFiles: ["packages/core/src/readings/team-week.test.ts"],
      phaseSection: "### Phase 55: Role Rates",
    });
    expect(phase55).toContain("<phase_contract>");
    expect(phase55).toContain("@phase 55");
    expect(phase55).toContain("MANDATORY");
    expect(phase55).toContain("describe.skip");
    expect(phase55).toContain("test.skip");
    expect(phase55).toContain("packages/core/src/readings/team-week.test.ts");
    expect(phase55).toContain("<phase_plan>");

    const phase1 = formatPhaseContractContext({
      featureId: "002-core-domain",
      phaseNumber: 1,
    });
    expect(phase1).toContain("@phase 1");
    expect(phase1).toContain("active (unskipped)");
    expect(phase1).not.toContain("MANDATORY");
  });

  it("collects unlisted-file, missing-tag, and missing-skip errors together in TestGenerationValidationError", () => {
    const matrix = buildGapMatrix([
      {
        ac: "FR-055",
        criterion: "Role rate calculation",
        testType: "unit",
        testFile: "packages/core/src/readings/role-rates.test.ts",
        testExists: "yes",
        phase: "phase-55",
      },
    ]);

    let caught: unknown;
    try {
      validateTestGenerationIntents(
        [
          {
            action: "WRITE_FILE",
            filePath: "packages/core/src/readings/role-rates.test.ts",
            content:
              'import { it, expect } from "vitest";\nit("FR-055", () => expect(1).toBe(2));\n',
          },
          { action: "WRITE_FILE", filePath: MATRIX_PATH, content: matrix },
        ],
        FEATURE_ID,
        ".test.ts",
        {
          requirePhaseContracts: true,
          targetPhase: 55,
          expectedTestFiles: [
            "packages/core/src/readings/weekly-multiplier.test.ts",
            "packages/core/src/readings/range.test.ts",
            "packages/core/src/readings/team-week.test.ts",
          ],
        },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TestGenerationValidationError);
    const err = caught as TestGenerationValidationError;
    expect(err.errors.length).toBeGreaterThanOrEqual(3);
    expect(err.message).toContain("not listed in plan.md");
    expect(err.message).toContain("@phase 55");
    expect(err.message).toContain("skip wrapper");
  });

  it("accepts updating an existing test file carrying an earlier @phase tag when targetPhase and skip wrapper are present", () => {
    const existingPath = "packages/core/src/readings/team-week.test.ts";
    const matrix = buildGapMatrix([
      {
        ac: "FR-055",
        criterion: "Team week role rate",
        testType: "unit",
        testFile: existingPath,
        testExists: "yes",
        phase: "phase-55",
      },
    ]);

    const paths = validateTestGenerationIntents(
      [
        {
          action: "WRITE_FILE",
          filePath: existingPath,
          content: [
            "/** @phase 12 */",
            'import { describe, expect, it } from "vitest";',
            'describe("existing", () => { it("passes", () => expect(1).toBe(1)); });',
            "/** @phase 55 */",
            'describe.skip("FR-055", () => { it("role rate", () => expect(1).toBe(2)); });',
          ].join("\n"),
        },
        { action: "WRITE_FILE", filePath: MATRIX_PATH, content: matrix },
      ],
      FEATURE_ID,
      ".test.ts",
      {
        existingFiles: new Set([existingPath]),
        requirePhaseContracts: true,
        targetPhase: 55,
        expectedTestFiles: [existingPath],
      },
    );

    expect(paths).toEqual([existingPath, MATRIX_PATH]);
  });

  it("formatTestGenerationRepairPrompt lists all errors and rejected files", () => {
    const prompt = formatTestGenerationRepairPrompt(
      "Generate tests for 002-core-domain phase p55",
      ["Error one", "Error two"],
      ["packages/core/src/readings/role-rates.test.ts"],
    );
    expect(prompt).toContain("<validation_repair>");
    expect(prompt).toContain("1. Error one");
    expect(prompt).toContain("2. Error two");
    expect(prompt).toContain("packages/core/src/readings/role-rates.test.ts");
  });
});

describe("Issue #370: preserves existing gap-matrix.md phases on single-phase runs", () => {
  const existingMatrix = [
    "# Gap Matrix",
    "",
    "## Shared Requirements",
    "",
    "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
    "|---|---|---|---|---|---|---|",
    "| FR-001 | Calendar load | unit | src/cal.test.ts | yes | T001 | phase-01 |",
    "| FR-002 | Range filter | unit | src/range.test.ts | yes | T002 | phase-02 |",
    "| FR-017 | Old phase 17 row | unit | src/old17.test.ts | yes | | phase-17 |",
    "",
    "## Notes",
    "Keep this section verbatim.",
  ].join("\n");

  it("mergePhaseRowsIntoGapMatrix merges a pure single-phase delta and replaces prior rows for targetPhase", () => {
    const incomingDelta = [
      "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
      "|---|---|---|---|---|---|---|",
      "| FR-017B | New phase 17 row | unit | src/new17.test.ts | yes | | phase-17 |",
    ].join("\n");

    const merged = mergePhaseRowsIntoGapMatrix(
      existingMatrix,
      incomingDelta,
      17,
    );
    expect(merged).not.toBeNull();
    expect(merged).toContain("## Shared Requirements");
    expect(merged).toContain("FR-001");
    expect(merged).toContain("FR-002");
    expect(merged).not.toContain("Old phase 17 row");
    expect(merged).toContain("FR-017B");
    expect(merged).toContain("Keep this section verbatim.");
  });

  it("mergePhaseRowsIntoGapMatrix returns null for partial truncation and validation rejects dropped phases", () => {
    const truncated = [
      "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
      "|---|---|---|---|---|---|---|",
      "| FR-001 | Calendar load | unit | src/cal.test.ts | yes | T001 | phase-01 |",
      "| FR-017 | Phase 17 row | unit | src/new17.test.ts | yes | | phase-17 |",
    ].join("\n");

    expect(
      mergePhaseRowsIntoGapMatrix(existingMatrix, truncated, 17),
    ).toBeNull();

    expect(() =>
      validateTestGenerationIntents(
        [
          {
            action: "WRITE_FILE",
            filePath: "src/new17.test.ts",
            content:
              '/** @phase 17 */\nimport { describe, it, expect } from "vitest";\ndescribe.skip("FR-017", () => { it("ok", () => expect(1).toBe(2)); });\n',
          },
          {
            action: "WRITE_FILE",
            filePath: MATRIX_PATH,
            content: truncated,
          },
        ],
        FEATURE_ID,
        ".test.ts",
        {
          targetPhase: 17,
          requirePhaseContracts: true,
          existingGapMatrix: existingMatrix,
        },
      ),
    ).toThrow(/dropped existing phase\(s\).*phase-02/);
  });

  it("formatPhaseContractContext mentions gap matrix preservation for single-phase runs", () => {
    const ctx = formatPhaseContractContext({
      featureId: "018-calendar-range",
      phaseNumber: 17,
    });
    expect(ctx).toContain("Gap matrix preservation:");
    expect(ctx).toContain("specs/018-calendar-range/gap-matrix.md");
  });
});
