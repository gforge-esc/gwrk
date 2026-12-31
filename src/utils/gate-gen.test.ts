/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * @phase 2
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { z } from "zod";
import * as gateGen from "./gate-gen.js";
import { generateGateBrief, parseGapMatrix, generateDeterministicGates, discoverTestFile, generateFilesystemGates, lintGateScript, GapMatrixHeaderError, normalizeTestType, generateRunner } from "./gate-gen.js";
import type { GateBrief } from "./gate-gen.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

describe("gate-gen", () => {
  function makeTempFeature(
    opts: {
      contracts?: Record<string, string>;
    } = {},
  ): string {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-gen-test-"));
    if (opts.contracts) {
      const contractsDir = path.join(tempDir, "contracts");
      fs.mkdirSync(contractsDir, { recursive: true });
      for (const [name, content] of Object.entries(opts.contracts)) {
        fs.writeFileSync(path.join(contractsDir, name), content);
      }
    }
    return tempDir;
  }

  it("should produce valid GateBrief JSON", () => {
    const tempDir = makeTempFeature();
    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Create src/utils/signal.ts",
            description: "Implement withSignal() wrapper",
            status: "open" as const,
            gateScript: "gates/T001-gate.sh",
          },
        ],
        doneWhen: ["`pnpm build`"],
      },
    ];

    const briefPath = generateGateBrief(tempDir, phases, "test-feature");
    const brief: GateBrief = JSON.parse(fs.readFileSync(briefPath, "utf-8"));

    expect(brief.feature).toBe("test-feature");
    expect(brief.projectType).toBe("gwrk-typescript");
    expect(brief.tasks).toHaveLength(1);
    expect(brief.tasks[0].taskId).toBe("T001");
    expect(brief.tasks[0].primaryFile).toBe("src/utils/signal.ts");
    expect(brief.tasks[0].fileType).toBe("typescript");

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("should classify .test.ts files as test type", () => {
    const tempDir = makeTempFeature();
    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Write src/app.test.ts",
            status: "open" as const,
            gateScript: "gates/T001-gate.sh",
          },
        ],
      },
    ];

    const briefPath = generateGateBrief(tempDir, phases, "test-feature");
    const brief: GateBrief = JSON.parse(fs.readFileSync(briefPath, "utf-8"));

    expect(brief.tasks[0].fileType).toBe("test");
    expect(brief.tasks[0].primaryFile).toBe("src/app.test.ts");

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("should extract identifiers from descriptions", () => {
    const tempDir = makeTempFeature();
    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Implement src/utils/signal.ts",
            description:
              "Add `withSignal` function and `CommandError` class. Must export `formatDuration` helper.",
            status: "open" as const,
            gateScript: "gates/T001-gate.sh",
          },
        ],
      },
    ];

    const briefPath = generateGateBrief(tempDir, phases, "test-feature");
    const brief: GateBrief = JSON.parse(fs.readFileSync(briefPath, "utf-8"));

    expect(brief.tasks[0].identifiers).toContain("withSignal");
    expect(brief.tasks[0].identifiers).toContain("CommandError");
    expect(brief.tasks[0].identifiers).toContain("formatDuration");

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("should match contract refs when contracts exist", () => {
    const tempDir = makeTempFeature({
      contracts: {
        "signal.md": "# Contract: Signal\n\nwithSignal() wrapper.",
        "output.md": "# Contract: Output\n\nCommandOutput interface.",
      },
    });
    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Implement signal wrapper",
            description: "Per signal contract, add withSignal()",
            status: "open" as const,
            gateScript: "gates/T001-gate.sh",
          },
        ],
      },
    ];

    const briefPath = generateGateBrief(tempDir, phases, "test-feature");
    const brief: GateBrief = JSON.parse(fs.readFileSync(briefPath, "utf-8"));

    expect(brief.tasks[0].contractRefs).toContain("contracts/signal.md");

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("should include doneWhen commands relevant to the task file", () => {
    const tempDir = makeTempFeature();
    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Implement src/utils/signal.ts",
            status: "open" as const,
            gateScript: "gates/T001-gate.sh",
          },
        ],
        doneWhen: [
          "`grep -q 'withSignal' src/utils/signal.ts`",
          "`pnpm build`",
        ],
      },
    ];

    const briefPath = generateGateBrief(tempDir, phases, "test-feature");
    const brief: GateBrief = JSON.parse(fs.readFileSync(briefPath, "utf-8"));

    expect(brief.tasks[0].doneWhenCommands).toContain(
      "grep -q 'withSignal' src/utils/signal.ts",
    );
    // pnpm build doesn't reference signal.ts by name so it shouldn't match
    expect(brief.tasks[0].doneWhenCommands).not.toContain("pnpm build");

    fs.rmSync(tempDir, { recursive: true, force: true });
  });
});

// ─── Gap Matrix Tests (TR-011, TR-012, FR-012, ADR-005 §8) ──────────────────

describe("parseGapMatrix (TR-011)", () => {
  it("should parse a valid gap matrix markdown table", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gap-matrix-test-"));
    const matrixPath = path.join(tempDir, "gap-matrix.md");

    fs.writeFileSync(
      matrixPath,
      `# Gap Matrix

| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|----|---------------------|-----------|-----------|-------------|------|
| FR-001 | Every gate has functional assertion | unit | gate-gen.test.ts | ✅ | T001 |
| FR-002 | define tasks calls LLM | functional | tasks-generate.test.ts | ✅ | T002 |
| FR-010 | define tests produces gap-matrix | functional | tests-generate.test.ts | ❌ | T010 |
| FR-012 | Gate generation deterministic | unit | gate-gen.test.ts | ✅ | T012 |
`,
    );

    const rows = parseGapMatrix(matrixPath);

    expect(rows).toHaveLength(4);
    expect(rows[0].ac).toBe("FR-001");
    expect(rows[0].testType).toBe("unit");
    expect(rows[0].testFile).toBe("gate-gen.test.ts");
    expect(rows[0].testExists).toBe(true);
    expect(rows[0].gate).toBe("T001");

    expect(rows[2].ac).toBe("FR-010");
    expect(rows[2].testExists).toBe(false);
    expect(rows[2].gate).toBe("T010");

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("should return empty array for missing file", () => {
    const rows = parseGapMatrix("/nonexistent/path/gap-matrix.md");
    expect(rows).toEqual([]);
  });

  it("should return empty array for file without table", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gap-matrix-test-"));
    const matrixPath = path.join(tempDir, "gap-matrix.md");
    fs.writeFileSync(matrixPath, "# Gap Matrix\n\nNo table here.\n");

    const rows = parseGapMatrix(matrixPath);
    expect(rows).toEqual([]);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("should handle — (dash) values as null", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gap-matrix-test-"));
    const matrixPath = path.join(tempDir, "gap-matrix.md");

    fs.writeFileSync(
      matrixPath,
      `| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|----|---------------------|-----------|-----------|-------------|------|
| FR-005 | Doc requirement | structural | — | ❌ | — |
`,
    );

    const rows = parseGapMatrix(matrixPath);
    expect(rows).toHaveLength(1);
    expect(rows[0].testFile).toBeNull();
    expect(rows[0].gate).toBeNull();
    expect(rows[0].testType).toBe("structural");

    fs.rmSync(tempDir, { recursive: true, force: true });
  });
});

describe("generateDeterministicGates (TR-011, FR-012)", () => {
  function makeTempFeatureWithMatrix(
    matrixContent: string,
    existingGates?: Record<string, string>,
  ): string {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-gates-test-"));
    fs.writeFileSync(path.join(tempDir, "gap-matrix.md"), matrixContent);
    const gatesDir = path.join(tempDir, "gates");
    fs.mkdirSync(gatesDir, { recursive: true });
    if (existingGates) {
      for (const [name, content] of Object.entries(existingGates)) {
        fs.writeFileSync(path.join(gatesDir, name), content, { mode: 0o755 });
      }
    }
    return tempDir;
  }

  const phases = [
    {
      id: "phase-01",
      title: "Phase 1",
      tasks: [
        { id: "T001", title: "Task 1", description: "Test task", status: "open" as const, gateScript: "gates/T001-gate.sh" },
      ],
    },
  ];

  it("should generate vitest gate scripts for ✅ rows", () => {
    const tempDir = makeTempFeatureWithMatrix(
      `| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|----|---------------------|-----------|-----------|-------------|------|
| FR-001 | Gate assertion | unit | gate-gen.test.ts | ✅ | T001 |
| FR-012 | Deterministic gates | unit | gate-gen.test.ts | ✅ | T001 |
`,
    );

    const result = generateDeterministicGates(
      tempDir,
      path.join(tempDir, "gap-matrix.md"),
      phases,
    );

    expect(result.generated).toBe(2);
    expect(result.skipped).toBe(0);

    const gatePath = path.join(tempDir, "gates", "T001-gate.sh");
    expect(fs.existsSync(gatePath)).toBe(true);

    const content = fs.readFileSync(gatePath, "utf-8");
    expect(content).toContain("pnpm vitest run gate-gen.test.ts");
    expect(content).toContain("FR-001|FR-012");
    expect(content).toContain("# AUTHORED");
    expect(content).toContain("# Generated from gap-matrix.md");

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("should skip structural rows", () => {
    const tempDir = makeTempFeatureWithMatrix(
      `| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|----|---------------------|-----------|-----------|-------------|------|
| FR-001 | Gate assertion | unit | gate-gen.test.ts | ✅ | T001 |
| FR-005 | Doc exists | structural | — | ❌ | T005 |
`,
    );

    const result = generateDeterministicGates(
      tempDir,
      path.join(tempDir, "gap-matrix.md"),
      phases,
    );

    expect(result.generated).toBe(1);
    expect(result.skipped).toBe(1);

    // T005 gate should NOT be generated (structural)
    expect(fs.existsSync(path.join(tempDir, "gates", "T005-gate.sh"))).toBe(false);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("should skip ❌ rows (test doesn't exist yet)", () => {
    const tempDir = makeTempFeatureWithMatrix(
      `| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|----|---------------------|-----------|-----------|-------------|------|
| FR-010 | Gap matrix production | functional | tests-generate.test.ts | ❌ | T010 |
`,
    );

    const result = generateDeterministicGates(
      tempDir,
      path.join(tempDir, "gap-matrix.md"),
      phases,
    );

    expect(result.generated).toBe(0);
    expect(result.skipped).toBe(1);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("should preserve existing # AUTHORED gates", () => {
    const customContent = "#!/bin/bash\n# AUTHORED\n# My custom gate logic\npnpm vitest run custom.test.ts\n";

    const tempDir = makeTempFeatureWithMatrix(
      `| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|----|---------------------|-----------|-----------|-------------|------|
| FR-001 | Gate assertion | unit | gate-gen.test.ts | ✅ | T001 |
`,
      { "T001-gate.sh": customContent },
    );

    const result = generateDeterministicGates(
      tempDir,
      path.join(tempDir, "gap-matrix.md"),
      phases,
    ) as ReturnType<typeof generateDeterministicGates> & {
      preserved?: number;
    };

    expect(result.generated).toBe(0);
    expect(result.preserved).toBe(1);
    expect(result.skipped).toBe(0);

    // Content should be unchanged
    const content = fs.readFileSync(path.join(tempDir, "gates", "T001-gate.sh"), "utf-8");
    expect(content).toBe(customContent);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("should return zeros for missing gap matrix", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-gates-test-"));
    fs.mkdirSync(path.join(tempDir, "gates"), { recursive: true });

    const result = generateDeterministicGates(
      tempDir,
      path.join(tempDir, "gap-matrix.md"),
      phases,
    );

    expect(result.generated).toBe(0);
    expect(result.skipped).toBe(0);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });
});

// ─── Filesystem Gate Tests (FM-1/2/3) ────────────────────────────────────────

describe("discoverTestFile (FM-1)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discover-test-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("should find conventional test file (foo.ts → foo.test.ts)", () => {
    const srcFile = path.join(tempDir, "foo.ts");
    const testFile = path.join(tempDir, "foo.test.ts");
    fs.writeFileSync(srcFile, "export const foo = 1;");
    fs.writeFileSync(testFile, "test('foo', () => {});");

    expect(discoverTestFile(srcFile)).toBe(testFile);
  });

  it("should return null when no test file exists", () => {
    const srcFile = path.join(tempDir, "bar.ts");
    fs.writeFileSync(srcFile, "export const bar = 1;");

    expect(discoverTestFile(srcFile)).toBeNull();
  });

  it("should return the file itself if it IS a test file", () => {
    const testFile = path.join(tempDir, "baz.test.ts");
    fs.writeFileSync(testFile, "test('baz', () => {});");

    expect(discoverTestFile(testFile)).toBe(testFile);
  });

  it("should return null for empty string", () => {
    expect(discoverTestFile("")).toBeNull();
  });

  // 028 T008: a doc target must NOT be returned as its own test file. The
  // `.ts|.js → .test.$1` replace is a no-op on any other extension, so without
  // the extension guard an existing .md/.sql/.sh path came back unchanged and
  // generateFilesystemGates emitted `vitest run <doc>` — a gate that can never
  // exit 0 because the path matches no test include.
  it("should return null for a non-ts/js file that exists (doc targets)", () => {
    for (const name of ["ADR-007.md", "schema.sql", "deploy.sh", "ci.yml", "pkg.json"]) {
      const docFile = path.join(tempDir, name);
      fs.writeFileSync(docFile, "content");

      expect(discoverTestFile(docFile)).toBeNull();
    }
  });
});

describe("lintGateScript (021 FR-007 — polyglot functional verbs)", () => {
  it("does not flag a pytest gate as hollow", () => {
    const gate = [
      "#!/bin/bash",
      "set -euo pipefail",
      "test -f src/foo.py || { echo FAIL >&2; exit 1; }",
      "pytest tests/foo.py -v || { echo FAIL >&2; exit 1; }",
      'echo "PASS"',
    ].join("\n");
    expect(lintGateScript(gate)).toEqual([]);
  });

  it("does not flag a `make test:auth` gate as hollow", () => {
    const gate = [
      "set -euo pipefail",
      "make test:auth || { echo FAIL >&2; exit 1; }",
      'echo "PASS"',
    ].join("\n");
    expect(lintGateScript(gate)).toEqual([]);
  });

  it("still flags a test -f-only gate as hollow (regression guard)", () => {
    const gate = ["set -euo pipefail", "test -f src/foo.py", 'echo "PASS"'].join("\n");
    expect(lintGateScript(gate)).toContain("test -f as sole assertion (hollow gate)");
  });
});

describe("generateFilesystemGates (FM-1/2/3)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-gates-test-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("should generate vitest gate when test file exists", () => {
    // Create source + test files
    const srcDir = path.join(tempDir, "src", "utils");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, "foo.ts"), "export const foo = 1;");
    fs.writeFileSync(path.join(srcDir, "foo.test.ts"), "test('foo', () => {});");

    // Change to tempDir so relative paths resolve
    const origCwd = process.cwd();
    process.chdir(tempDir);

    try {
      const phases = [
        {
          id: "phase-01",
          title: "Phase 1",
          tasks: [
            {
              id: "T001",
              title: "Implement src/utils/foo.ts",
              description: "Add foo utility",
              status: "open" as const,
              gateScript: "gates/T001-gate.sh",
            },
          ],
        },
      ];

      const result = generateFilesystemGates(tempDir, phases);

      expect(result.generated).toBe(1);
      const gatePath = path.join(tempDir, "gates", "T001-gate.sh");
      expect(fs.existsSync(gatePath)).toBe(true);

      const content = fs.readFileSync(gatePath, "utf-8");
      expect(content).toContain("pnpm vitest run");
      expect(content).toContain("src/utils/foo.test.ts");
      expect(content).toContain("# Generated from filesystem convention");
    } finally {
      process.chdir(origCwd);
    }
  });

  it("should skip gate when primary file does not exist on disk (K.TO-BE §3)", () => {
    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T002",
            title: "Implement src/config.ts",
            description: "Config module (no tests)",
            status: "open" as const,
            gateScript: "gates/T002-gate.sh",
          },
        ],
      },
    ];

    const result = generateFilesystemGates(tempDir, phases);

    // K.TO-BE §3: file doesn't exist on disk → skip, don't generate bogus gate
    expect(result.skipped).toBe(1);
    expect(result.generated).toBe(0);
    expect(fs.existsSync(path.join(tempDir, "gates", "T002-gate.sh"))).toBe(false);
  });

  it("should preserve PE-authored gates (no filesystem convention marker)", () => {
    const gatesDir = path.join(tempDir, "gates");
    fs.mkdirSync(gatesDir, { recursive: true });
    const customContent = "#!/bin/bash\n# AUTHORED\npnpm vitest run custom.test.ts\n";
    fs.writeFileSync(path.join(gatesDir, "T003-gate.sh"), customContent);

    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T003",
            title: "Implement src/custom.ts",
            description: "Custom module",
            status: "open" as const,
            gateScript: "gates/T003-gate.sh",
          },
        ],
      },
    ];

    const result = generateFilesystemGates(tempDir, phases);

    expect(result.skipped).toBe(1);
    expect(result.generated).toBe(0);
    // Content must be unchanged
    const content = fs.readFileSync(path.join(gatesDir, "T003-gate.sh"), "utf-8");
    expect(content).toBe(customContent);
  });

  it("should skip tasks with no extractable file path", () => {
    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T004",
            title: "Update documentation",
            description: "General docs update",
            status: "open" as const,
            gateScript: "gates/T004-gate.sh",
          },
        ],
      },
    ];

    const result = generateFilesystemGates(tempDir, phases);
    expect(result.skipped).toBe(1);
    expect(result.generated).toBe(0);
  });
});

describe("parseGapMatrix — column-name resolution (028 regression)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gap-matrix-cols-"));
  });
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function write(md: string): string {
    const p = path.join(tempDir, "gap-matrix.md");
    fs.writeFileSync(p, md);
    return p;
  }

  // 005/007/010 shape: canonical 6 columns, Gate column empty on every row.
  // Previously: the empty cell was filtered out, leaving 5 cells, tripping
  // `cells.length < 6` — the row vanished.
  it("keeps a canonical row whose Gate cell is empty", () => {
    const rows = parseGapMatrix(
      write(
        `| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|----|---------------------|-----------|-----------|-------------|------|
| FR-001 | some criterion | unit | tests/a.test.js | ✅ |  |
`,
      ),
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].ac).toBe("FR-001");
    expect(rows[0].testType).toBe("unit");
    expect(rows[0].testFile).toBe("tests/a.test.js");
    expect(rows[0].testExists).toBe(true);
    expect(rows[0].gate).toBeNull();
  });

  // 009 shape: extra `Phase` column sits BETWEEN Test Exists and Gate. The
  // Phase value ("2, 3") used to be read as the gate id, producing the file
  // `2, 3-gate.sh`.
  it("does not mistake a trailing Phase column for the Gate column", () => {
    const rows = parseGapMatrix(
      write(
        `| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Phase | Gate |
|----|---------------------|-----------|-----------|-------------|-------|------|
| FR-008 | some criterion | unit | tests/today.test.js | ✅ | 2, 3 |  |
`,
      ),
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].gate).toBeNull();
    expect(rows[0].testType).toBe("unit");
    expect(rows[0].testFile).toBe("tests/today.test.js");
  });

  // 008/011 shape: extra `Phase` column sits at index 2, so the fixed-index
  // destructure read it as Test Type ("1 + 3") and failed the whitelist.
  it("does not mistake a leading Phase column for Test Type", () => {
    const rows = parseGapMatrix(
      write(
        `| AC | Acceptance Criterion | Phase | Test Type | Test File | Test Exists | Gate |
|----|---------------------|-------|-----------|-----------|-------------|------|
| FR-002 | some criterion | 1 + 3 | unit | tests/b.test.js | ✅ | T002 |
`,
      ),
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].testType).toBe("unit");
    expect(rows[0].testFile).toBe("tests/b.test.js");
    expect(rows[0].gate).toBe("T002");
  });

  it("ignores rows from a foreign table of different width", () => {
    const rows = parseGapMatrix(
      write(
        `| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|----|---------------------|-----------|-----------|-------------|------|
| FR-001 | real row | unit | tests/a.test.js | ✅ | T001 |

## RED status

| Suite | Phase | Result | Why it is RED |
|-------|-------|--------|---------------|
| ragb.test.js | 2 | # fail 1 | _lib/ragb.js absent |
`,
      ),
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].ac).toBe("FR-001");
  });

  it("ignores a repeated header row inside the table", () => {
    const rows = parseGapMatrix(
      write(
        `| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|----|---------------------|-----------|-----------|-------------|------|
| FR-001 | real row | unit | tests/a.test.js | ✅ | T001 |
| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
| FR-002 | after the repeat | unit | tests/b.test.js | ✅ | T002 |
`,
      ),
    );

    expect(rows.map((r) => r.ac)).toEqual(["FR-001", "FR-002"]);
  });

  it("throws GapMatrixHeaderError naming the missing column", () => {
    const p = write(
      `| AC | Acceptance Criterion | Test Type | Test File | Test Exists |
|----|---------------------|-----------|-----------|-------------|
| FR-001 | no gate column at all | unit | tests/a.test.js | ✅ |
`,
    );

    expect(() => parseGapMatrix(p)).toThrow(GapMatrixHeaderError);
    expect(() => parseGapMatrix(p)).toThrow(/Gate/);
  });

  it("still returns [] for a missing file and for a file with no table", () => {
    expect(parseGapMatrix(path.join(tempDir, "nope.md"))).toEqual([]);
    expect(parseGapMatrix(write("# Gap Matrix\n\nNo table here.\n"))).toEqual([]);
  });
});

describe("normalizeTestType (028 — compound authored vocabulary)", () => {
  it("takes the behavioral type out of a compound value", () => {
    expect(normalizeTestType("unit + gate")).toBe("unit");
    expect(normalizeTestType("gate + integration")).toBe("integration");
    expect(normalizeTestType("unit + gate + integration")).toBe("unit");
    expect(normalizeTestType("gate + unit")).toBe("unit");
  });

  it("strips markdown decoration", () => {
    expect(normalizeTestType("`[integration]`")).toBe("integration");
    expect(normalizeTestType("**unit**")).toBe("unit");
  });

  it("falls back to structural when no behavioral type is named", () => {
    expect(normalizeTestType("gate")).toBe("structural");
    expect(normalizeTestType("")).toBe("structural");
    expect(normalizeTestType("Test Type")).toBe("structural");
  });

  it("passes bare canonical values through", () => {
    for (const t of ["unit", "functional", "integration", "e2e", "structural"]) {
      expect(normalizeTestType(t)).toBe(t);
    }
  });
});

describe("parseGapMatrix — compound Test Type rows survive (028)", () => {
  it("keeps a `unit + gate` row as a unit row", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gap-matrix-tt-"));
    const p = path.join(tempDir, "gap-matrix.md");
    fs.writeFileSync(
      p,
      `| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|----|---------------------|-----------|-----------|-------------|------|
| FR-001 | compound | unit + gate | tests/a.test.js | ✅ | T001 |
| FR-002 | gate only | gate | tests/b.test.js | ✅ | T002 |
`,
    );

    const rows = parseGapMatrix(p);
    expect(rows).toHaveLength(2);
    expect(rows[0].testType).toBe("unit");
    expect(rows[1].testType).toBe("structural");

    fs.rmSync(tempDir, { recursive: true, force: true });
  });
});

describe("generateDeterministicGates — gate id must be a task id (028)", () => {
  it("skips a gate id that no task owns and reports it", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-id-"));
    const featureDir = path.join(tempDir, "specs", "009-x");
    fs.mkdirSync(featureDir, { recursive: true });
    const matrixPath = path.join(featureDir, "gap-matrix.md");
    fs.writeFileSync(
      matrixPath,
      `| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|----|---------------------|-----------|-----------|-------------|------|
| FR-001 | bogus gate id | unit | tests/a.test.js | ✅ | 2, 3 |
| FR-002 | real gate id | unit | tests/b.test.js | ✅ | T001 |
`,
    );

    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Task 1",
            description: "tests/b.test.js",
            status: "open" as const,
            gateScript: "gates/T001-gate.sh",
          },
        ],
      },
    ];

    const result = generateDeterministicGates(featureDir, matrixPath, phases);

    expect(result.invalidGateIds).toContain("2, 3");
    expect(fs.existsSync(path.join(featureDir, "gates", "2, 3-gate.sh"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(featureDir, "gates", "T001-gate.sh"))).toBe(
      true,
    );

    fs.rmSync(tempDir, { recursive: true, force: true });
  });
});

describe("generateRunner — no vacuous green (028)", () => {
  let gatesDir: string;
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-runner-"));
    gatesDir = path.join(tempDir, "gates");
    fs.mkdirSync(gatesDir, { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const runnerPath = () => path.join(gatesDir, "run-all-gates.sh");

  it("does not emit a runner when there are no gate files", () => {
    generateRunner(gatesDir);
    expect(fs.existsSync(runnerPath())).toBe(false);
  });

  it("removes a stale runner when the gate files are gone", () => {
    fs.writeFileSync(runnerPath(), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    generateRunner(gatesDir);
    expect(fs.existsSync(runnerPath())).toBe(false);
  });

  it("emits a runner when at least one gate file exists", () => {
    fs.writeFileSync(
      path.join(gatesDir, "T001-gate.sh"),
      "#!/bin/bash\nexit 0\n",
      { mode: 0o755 },
    );
    generateRunner(gatesDir);
    expect(fs.existsSync(runnerPath())).toBe(true);
  });

  it("emits a runner that fails when its glob finds nothing", () => {
    fs.writeFileSync(
      path.join(gatesDir, "T001-gate.sh"),
      "#!/bin/bash\nexit 0\n",
      { mode: 0o755 },
    );
    generateRunner(gatesDir);

    // Simulate the state that produced the vacuous pass: runner present,
    // gate files gone. Stub the build pre-flight so only the glob is under test.
    fs.unlinkSync(path.join(gatesDir, "T001-gate.sh"));
    const body = fs
      .readFileSync(runnerPath(), "utf-8")
      .replace(/if pnpm build[^\n]*/, "if true; then");
    fs.writeFileSync(runnerPath(), body, { mode: 0o755 });

    const r = spawnSync("bash", [runnerPath()], { encoding: "utf-8" });
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/no T\*-gate\.sh/);
  });
});

describe("GapMatrixHeaderError is fatal-shaped (028)", () => {
  it("is an Error carrying the offending header and missing columns", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gap-hdr-"));
    const p = path.join(tempDir, "gap-matrix.md");
    fs.writeFileSync(
      p,
      `| AC | Acceptance Criterion | Test Type | Test File | Test Exists |
|----|---------------------|-----------|-----------|-------------|
| FR-001 | no gate col | unit | tests/a.test.js | ✅ |
`,
    );

    let caught: unknown;
    try {
      parseGapMatrix(p);
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(GapMatrixHeaderError);
    const err = caught as GapMatrixHeaderError;
    expect(err.missing).toEqual(["Gate"]);
    expect(err.header).toContain("Test Exists");
    expect(err.message).toContain("expected:");

    fs.rmSync(tempDir, { recursive: true, force: true });
  });
});

describe("generateDeterministicGates — never shadow a real inline gate (028)", () => {
  let tempDir: string;
  let featureDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-shadow-"));
    featureDir = path.join(tempDir, "specs", "009-x");
    fs.mkdirSync(featureDir, { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function matrix(): string {
    const p = path.join(featureDir, "gap-matrix.md");
    fs.writeFileSync(
      p,
      `| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|----|---------------------|-----------|-----------|-------------|------|
| FR-001 | has a real inline gate | unit | tests/a.test.js | ✅ | T001 |
| FR-002 | has only a path gateScript | unit | tests/b.test.js | ✅ | T002 |
`,
    );
    return p;
  }

  // runTaskGate strategy 1 (convention file) beats strategy 3 (inline), so
  // writing T001-gate.sh would REPLACE the authored inline gate with a weaker
  // generated one — and gwrk would report the weaker verdict.
  it("skips a task whose gateScript is a substantive inline gate", () => {
    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Task 1",
            description: "tests/a.test.js",
            status: "open" as const,
            gateScript: [
              'test -f "src/lib/today.js"',
              "grep -qE 'export .*composeToday' src/lib/today.js",
              "node --test --test-reporter=tap tests/a.test.js 2>&1 | grep -qE '# fail 0'",
            ].join("\n"),
          },
          {
            id: "T002",
            title: "Task 2",
            description: "tests/b.test.js",
            status: "open" as const,
            gateScript: "gates/T002-gate.sh",
          },
        ],
      },
    ];

    const result = generateDeterministicGates(featureDir, matrix(), phases);

    // T001 keeps its inline gate — no file written.
    expect(fs.existsSync(path.join(featureDir, "gates", "T001-gate.sh"))).toBe(
      false,
    );
    // T002 only names a (nonexistent) path, so generating is still correct.
    expect(fs.existsSync(path.join(featureDir, "gates", "T002-gate.sh"))).toBe(
      true,
    );
    expect(result.generated).toBeGreaterThan(0);
  });

  it("still generates when the inline gateScript is hollow", () => {
    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Task 1",
            description: "tests/a.test.js",
            status: "open" as const,
            gateScript: 'echo "TODO: author a gate"',
          },
        ],
      },
    ];

    generateDeterministicGates(featureDir, matrix(), phases);

    expect(fs.existsSync(path.join(featureDir, "gates", "T001-gate.sh"))).toBe(
      true,
    );
  });
});

// ─── Feature 059 Phase 2: Gap-Matrix Gate Resolution & Outcome Counts ────────

const GateGenResultSchema = z.object({
  generated: z.number().int().nonnegative(),
  inline: z.number().int().nonnegative(),
  preserved: z.number().int().nonnegative(),
  unmapped: z.number().int().nonnegative(),
  unmappedRows: z.array(z.string()),
  skipped: z.number().int().nonnegative(),
  invalidGateIds: z.array(z.string()),
});

describe("FR-006: resolves gap-matrix rows to tasks by phase and requirement ID", () => {
  let tempDir: string;
  let featureDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-gen-fr006-"));
    featureDir = path.join(tempDir, "specs", "059-fixture");
    fs.mkdirSync(featureDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("TR-006 / US-004: parses Phase column case-insensitively into normalized phase-NN on GapMatrixRow", () => {
    const matrixPath = path.join(featureDir, "gap-matrix.md");
    fs.writeFileSync(
      matrixPath,
      [
        "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | pHaSe |",
        "|---|---|---|---|---|---|---|",
        "| FR-006 | Normalized phase 1 | unit | src/a.test.ts | yes | | Phase 1 |",
        "| TR-006 | Normalized phase 2 | unit | src/b.test.ts | yes | | phase-2 |",
        "| US-004 | Normalized phase 3 | unit | src/c.test.ts | yes | | 3 |",
        "| TC-007 | Dash phase is null | unit | src/d.test.ts | yes | | — |",
      ].join("\n"),
    );

    const rows = parseGapMatrix(matrixPath) as Array<
      ReturnType<typeof parseGapMatrix>[number] & { phase?: string | null }
    >;

    expect(rows.map((row) => row.phase)).toEqual([
      "phase-01",
      "phase-02",
      "phase-03",
      null,
    ]);
  });

  it("TR-006 / US-004: resolves empty Gate cells by phase and FR-###, TR-###, US-###, and TC-### IDs when test and source basenames differ", () => {
    const matrixPath = path.join(featureDir, "gap-matrix.md");
    fs.writeFileSync(
      matrixPath,
      [
        "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
        "|---|---|---|---|---|---|---|",
        "| FR-006 | Phase 1 parser check | unit | src/contracts/alpha-check.test.ts | yes | | phase-01 |",
        "| FR-006 | Phase 2 parser check | unit | src/contracts/beta-check.test.ts | yes | | phase-02 |",
        "| TR-006 | Validator requirement check | unit | tests/portal/test_link_integrity.py | yes | | phase-02 |",
        "| US-004 | Done-when requirement check | integration | src/engine/handoff-verify.test.ts | yes | | phase-02 |",
        "| TC-007 | Policy constraint check | unit | src/checks/constraint-guard.test.ts | yes | | phase-02 |",
      ].join("\n"),
    );

    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Implement src/core/parser.ts",
            description: "Covers FR-006 baseline",
            status: "open" as const,
            gateScript: "gates/T001-gate.sh",
          },
        ],
      },
      {
        id: "phase-02",
        title: "Phase 2",
        tasks: [
          {
            id: "T002",
            title: "Create src/domain/resolver.ts",
            description: "Implements FR-006 phase 2 matching",
            status: "open" as const,
            gateScript: "gates/T002-gate.sh",
          },
          {
            id: "T003",
            title: "Update src/core/validator.ts (TR-006)",
            description: "Validates requirement links",
            status: "open" as const,
            gateScript: "gates/T003-gate.sh",
          },
          {
            id: "T004",
            title: "Update src/core/policy.ts",
            description: "Enforces TC-007 gate checks",
            status: "open" as const,
            gateScript: "gates/T004-gate.sh",
          },
        ],
        doneWhen: ["Confirm US-004 handoff verification"],
      },
    ];

    const result = GateGenResultSchema.parse(
      generateDeterministicGates(featureDir, matrixPath, phases),
    );

    expect(result.generated).toBe(5);
    expect(result.unmapped).toBe(0);
    expect(result.unmappedRows).toEqual([]);
    expect(
      fs.readFileSync(path.join(featureDir, "gates", "T001-gate.sh"), "utf-8"),
    ).toContain("src/contracts/alpha-check.test.ts");
    expect(
      fs.readFileSync(path.join(featureDir, "gates", "T002-gate.sh"), "utf-8"),
    ).toContain("src/contracts/beta-check.test.ts");
    expect(
      fs.readFileSync(path.join(featureDir, "gates", "T003-gate.sh"), "utf-8"),
    ).toContain("tests/portal/test_link_integrity.py");
    expect(
      fs.readFileSync(path.join(featureDir, "gates", "T004-gate.sh"), "utf-8"),
    ).toContain("src/checks/constraint-guard.test.ts");
  });

  it("TR-006 / US-004: resolves empty Gate rows via direct test file mention and polyglot source-stem fallback", () => {
    const matrixPath = path.join(featureDir, "gap-matrix.md");
    fs.writeFileSync(
      matrixPath,
      [
        "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
        "|---|---|---|---|---|---|---|",
        "| US-011 | Direct file mention | integration | tests/portal/test_portal.py | yes | | phase-01 |",
        "| US-012 | Go source stem match | unit | cmd/runner/status_test.go | yes | | phase-01 |",
      ].join("\n"),
    );

    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Implement portal checks",
            description: "Covered by tests/portal/test_portal.py",
            status: "open" as const,
            gateScript: "gates/T001-gate.sh",
          },
          {
            id: "T002",
            title: "Implement cmd/runner/status.go",
            description: "Runner status logic",
            status: "open" as const,
            gateScript: "gates/T002-gate.sh",
          },
        ],
      },
    ];

    const result = GateGenResultSchema.parse(
      generateDeterministicGates(featureDir, matrixPath, phases),
    );

    expect(result.generated).toBe(2);
    expect(result.unmapped).toBe(0);
    expect(fs.existsSync(path.join(featureDir, "gates", "T001-gate.sh"))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(featureDir, "gates", "T002-gate.sh"))).toBe(
      true,
    );
  });

  it("TR-006 / US-004: counts unresolvable behavioral rows as unmapped and records invalid explicit Gate IDs", () => {
    const matrixPath = path.join(featureDir, "gap-matrix.md");
    fs.writeFileSync(
      matrixPath,
      [
        "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
        "|---|---|---|---|---|---|---|",
        "| FR-098 | Unmatched behavioral row | unit | src/orphan.test.ts | yes | | phase-01 |",
        "| FR-099 | Invalid explicit gate ID | unit | src/bad-gate.test.ts | yes | T999 | phase-01 |",
      ].join("\n"),
    );

    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Create src/alpha.ts",
            description: "Alpha logic",
            status: "open" as const,
            gateScript: "gates/T001-gate.sh",
          },
          {
            id: "T002",
            title: "Create src/beta.ts",
            description: "Beta logic",
            status: "open" as const,
            gateScript: "gates/T002-gate.sh",
          },
        ],
      },
    ];

    const result = GateGenResultSchema.parse(
      generateDeterministicGates(featureDir, matrixPath, phases),
    );

    expect(result.generated).toBe(0);
    expect(result.unmapped).toBe(2);
    expect(result.invalidGateIds).toEqual(["T999"]);
    expect(result.unmappedRows).toHaveLength(2);
    expect(result.unmappedRows.join("\n")).toContain("FR-098");
    expect(result.unmappedRows.join("\n")).toContain("src/orphan.test.ts");
    expect(result.unmappedRows.join("\n")).toContain("FR-099");
    expect(fs.existsSync(path.join(featureDir, "gates", "T999-gate.sh"))).toBe(
      false,
    );
  });

  it("Issue #371: maps phase-scoped cross-cutting rows when the test file is declared anywhere in plan.md", () => {
    const planPath = path.join(featureDir, "plan.md");
    fs.writeFileSync(
      planPath,
      [
        "# Plan",
        "",
        "## Axioms",
        "| Axiom | Verification |",
        "|---|---|",
        "| Core boundary | `tests/workspace/core-boundary.test.ts` |",
        "",
        "## Verification",
        "- Privacy count check: `tests/workspace/verification-002-privacy.test.ts`",
        "",
        "### Phase 55: Role Rates",
      ].join("\n"),
    );

    const matrixPath = path.join(featureDir, "gap-matrix.md");
    fs.writeFileSync(
      matrixPath,
      [
        "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
        "|---|---|---|---|---|---|---|",
        "| TC-005 | Core boundary scan | integration | tests/workspace/core-boundary.test.ts | yes | | phase-55 |",
        "| VR-001 | Privacy mutation count | integration | tests/workspace/verification-002-privacy.test.ts | yes | | phase-55 |",
      ].join("\n"),
    );

    const phases = [
      {
        id: "phase-55",
        title: "Role Rates",
        tasks: [
          {
            id: "T100",
            title: "Modify role-rates.ts",
            description: "Implement role rates",
            status: "open" as const,
          },
          {
            id: "T101",
            title: "Modify team-week.ts",
            description: "Wire role rates",
            status: "open" as const,
          },
        ],
      },
    ];

    const result = GateGenResultSchema.parse(
      generateDeterministicGates(featureDir, matrixPath, phases, {
        type: "nodejs",
        toolchain: { test: "vitest" },
      }),
    );

    expect(result.unmapped).toBe(0);
    expect(result.generated).toBe(2);
    expect(
      fs.readFileSync(path.join(featureDir, "gates", "T100-gate.sh"), "utf-8"),
    ).toContain("tests/workspace/core-boundary.test.ts");
    expect(
      fs.readFileSync(path.join(featureDir, "gates", "T100-gate.sh"), "utf-8"),
    ).toContain("tests/workspace/verification-002-privacy.test.ts");
  });
});

describe("FR-007: syncPhaseTestTargetsFromGapMatrix merges gap-matrix test files into phase.testTargets", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-gen-fr007-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  type SyncFn = (
    gapMatrixPath: string,
    phases: Array<{
      id: string;
      title: string;
      tasks: Array<{
        id: string;
        title: string;
        description: string;
        status: "open";
        gateScript: string;
      }>;
      testTargets?: string[];
    }>,
  ) => boolean;

  function requireSyncFn(): SyncFn {
    const fn = (
      gateGen as unknown as { syncPhaseTestTargetsFromGapMatrix?: SyncFn }
    ).syncPhaseTestTargetsFromGapMatrix;
    expect(typeof fn).toBe("function");
    return fn as SyncFn;
  }

  it("TR-007 / US-004: merges behavioral test files into matching phases without duplicates and is idempotent", () => {
    const syncPhaseTestTargetsFromGapMatrix = requireSyncFn();
    const matrixPath = path.join(tempDir, "gap-matrix.md");
    fs.writeFileSync(
      matrixPath,
      [
        "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
        "|---|---|---|---|---|---|---|",
        "| FR-001 | Duplicate existing target | unit | src/existing.test.ts | yes | | phase-01 |",
        "| FR-002 | Added phase 1 target | unit | src/new-phase1.test.ts | yes | | phase-01 |",
        "| FR-006 | Added phase 2 target | unit | src/domain/gap-matrix.test.ts | yes | | phase-02 |",
        "| TR-012 | Structural row ignored | structural | src/architecture.test.ts | yes | | phase-02 |",
        "| FR-008 | Deferred row ignored | unit | src/deferred.test.ts | no | | phase-02 |",
      ].join("\n"),
    );

    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Implement src/existing.ts",
            description: "FR-001 FR-002",
            status: "open" as const,
            gateScript: "gates/T001-gate.sh",
          },
        ],
        testTargets: ["src/existing.test.ts"],
      },
      {
        id: "phase-02",
        title: "Phase 2",
        tasks: [
          {
            id: "T002",
            title: "Create src/domain/gap-matrix.ts",
            description: "FR-006",
            status: "open" as const,
            gateScript: "gates/T002-gate.sh",
          },
        ],
      },
    ];

    expect(syncPhaseTestTargetsFromGapMatrix(matrixPath, phases)).toBe(true);
    expect(phases[0].testTargets).toEqual([
      "src/existing.test.ts",
      "src/new-phase1.test.ts",
    ]);
    expect(phases[1].testTargets).toEqual(["src/domain/gap-matrix.test.ts"]);
    // Second pass with identical state reports no mutation.
    expect(syncPhaseTestTargetsFromGapMatrix(matrixPath, phases)).toBe(false);
  });

  it("TR-007 / US-004: returns false and leaves phase testTargets untouched when gap-matrix.md is absent", () => {
    const syncPhaseTestTargetsFromGapMatrix = requireSyncFn();
    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Implement src/existing.ts",
            description: "FR-001",
            status: "open" as const,
            gateScript: "gates/T001-gate.sh",
          },
        ],
        testTargets: ["src/plan-only.test.ts"],
      },
    ];

    expect(
      syncPhaseTestTargetsFromGapMatrix(
        path.join(tempDir, "missing-gap-matrix.md"),
        phases,
      ),
    ).toBe(false);
    expect(phases[0].testTargets).toEqual(["src/plan-only.test.ts"]);
  });
});

describe("FR-008: reports generated, inline, preserved, and unmapped counts separately and fails loudly on unmapped behavioral rows", () => {
  let tempDir: string;
  let featureDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-gen-fr008-"));
    featureDir = path.join(tempDir, "specs", "059-counts");
    fs.mkdirSync(path.join(featureDir, "gates"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("TR-008 / US-005: separates generated, inline, preserved, unmapped, and skipped counts in GateGenResult", () => {
    const authoredGate =
      "#!/bin/bash\n# AUTHORED\n# Hand-authored gate\npnpm vitest run src/preserved.test.ts\n";
    fs.writeFileSync(
      path.join(featureDir, "gates", "T003-gate.sh"),
      authoredGate,
      { mode: 0o755 },
    );

    const matrixPath = path.join(featureDir, "gap-matrix.md");
    fs.writeFileSync(
      matrixPath,
      [
        "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
        "|---|---|---|---|---|---|---|",
        "| FR-006 | Generates deterministic gate | unit | src/generated.test.ts | yes | T001 | phase-01 |",
        "| FR-007 | Satisfied by inline gateScript | unit | src/inline.test.ts | yes | T002 | phase-01 |",
        "| FR-008 | Preserves # AUTHORED gate | unit | src/preserved.test.ts | yes | T003 | phase-01 |",
        "| TR-012 | Structural doc check | structural | — | no | | phase-01 |",
        "| TR-013 | Deferred behavioral test | unit | src/deferred.test.ts | no | T001 | phase-01 |",
        "| FR-099 | Unmapped behavioral row | unit | src/orphan.test.ts | yes | | phase-02 |",
      ].join("\n"),
    );

    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Implement src/generated.ts",
            description: "Generated gate task",
            status: "open" as const,
            gateScript: "gates/T001-gate.sh",
          },
          {
            id: "T002",
            title: "Implement src/inline.ts",
            description: "Inline gate task",
            status: "open" as const,
            gateScript: "pnpm vitest run src/inline.test.ts",
          },
          {
            id: "T003",
            title: "Implement src/preserved.ts",
            description: "Preserved authored gate task",
            status: "open" as const,
            gateScript: "gates/T003-gate.sh",
          },
        ],
      },
      {
        id: "phase-02",
        title: "Phase 2",
        tasks: [
          {
            id: "T004",
            title: "Implement src/other-a.ts",
            description: "Unrelated task A",
            status: "open" as const,
            gateScript: "gates/T004-gate.sh",
          },
          {
            id: "T005",
            title: "Implement src/other-b.ts",
            description: "Unrelated task B",
            status: "open" as const,
            gateScript: "gates/T005-gate.sh",
          },
        ],
      },
    ];

    const result = GateGenResultSchema.parse(
      generateDeterministicGates(featureDir, matrixPath, phases),
    );

    expect(result.generated).toBe(1);
    expect(result.inline).toBe(1);
    expect(result.preserved).toBe(1);
    expect(result.unmapped).toBe(1);
    expect(result.skipped).toBe(2);
    expect(result.invalidGateIds).toEqual([]);
    expect(result.unmappedRows).toEqual([
      "FR-099 (src/orphan.test.ts, phase=phase-02)",
    ]);
    expect(fs.existsSync(path.join(featureDir, "gates", "T001-gate.sh"))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(featureDir, "gates", "T002-gate.sh"))).toBe(
      false,
    );
    expect(
      fs.readFileSync(path.join(featureDir, "gates", "T003-gate.sh"), "utf-8"),
    ).toBe(authoredGate);
  });

  it("TR-008 / US-005: counts invalid explicit Gate IDs on behavioral rows in unmapped and invalidGateIds rather than skipped", () => {
    const matrixPath = path.join(featureDir, "gap-matrix.md");
    fs.writeFileSync(
      matrixPath,
      [
        "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
        "|---|---|---|---|---|---|---|",
        "| FR-050 | Explicit invalid task ID | unit | src/bad.test.ts | yes | T999 | phase-01 |",
      ].join("\n"),
    );

    const phases = [
      {
        id: "phase-01",
        title: "Phase 1",
        tasks: [
          {
            id: "T001",
            title: "Implement src/good.ts",
            description: "Good task",
            status: "open" as const,
            gateScript: "gates/T001-gate.sh",
          },
        ],
      },
    ];

    const result = GateGenResultSchema.parse(
      generateDeterministicGates(featureDir, matrixPath, phases),
    );

    expect(result.generated).toBe(0);
    expect(result.inline).toBe(0);
    expect(result.preserved).toBe(0);
    expect(result.unmapped).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.invalidGateIds).toEqual(["T999"]);
    expect(result.unmappedRows[0]).toContain("FR-050");
    expect(result.unmappedRows[0]).toContain("src/bad.test.ts");
  });

  it("TR-008 / US-005: returns zeroed separate counts when gap-matrix.md is missing", () => {
    const result = GateGenResultSchema.parse(
      generateDeterministicGates(
        featureDir,
        path.join(featureDir, "missing-gap-matrix.md"),
        [],
      ),
    );

    expect(result).toEqual({
      generated: 0,
      inline: 0,
      preserved: 0,
      unmapped: 0,
      unmappedRows: [],
      skipped: 0,
      invalidGateIds: [],
    });
  });
});
