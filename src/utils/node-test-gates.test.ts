/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { validateTestGenerationIntents } from "../domain/test-generation.js";
import { discoverTestFile, generateDeterministicGates } from "./gate-gen.js";

describe("Node consumer test-to-gate contract", () => {
  const matrix = (gate = "") => `| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |
|---|---|---|---|---|---|
| TR-001 | Adds two values | unit | src/total.test.mjs | yes | ${gate} |
`;
  it("maps a yes coverage row and .mjs source to an executable Node gate", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-node-gate-"));
    const previous = process.cwd();
    try {
      const feature = path.join(root, "specs/001-native");
      fs.mkdirSync(feature, { recursive: true });
      fs.mkdirSync(path.join(root, "src"));
      fs.writeFileSync(path.join(root, "src/total.mjs"), "export const total=()=>0;");
      fs.writeFileSync(path.join(root, "src/total.test.mjs"), "import test from 'node:test';import assert from 'node:assert/strict';import {total} from './total.mjs';test('TR-001',()=>assert.equal(total(2,3),5));");
      const coverage = path.join(feature, "gap-matrix.md");
      fs.writeFileSync(coverage, matrix());
      process.chdir(root);
      const result = generateDeterministicGates(feature, coverage, [{ id: "phase-01", title: "Total", tasks: [{ id: "T001", title: "Implement src/total.mjs", status: "open", gateScript: "gates/T001-gate.sh" }] }], { type: "javascript", stack: { language: "JavaScript" }, toolchain: { test: "node-test", testExtension: ".test.mjs", sourceExtension: ".mjs" } });
      expect(result.generated).toBe(1);
      const gate = path.join(feature, "gates/T001-gate.sh");
      const script = fs.readFileSync(gate, "utf8");
      expect(script).toContain("node --test src/total.test.mjs");
      expect(script).not.toMatch(/pnpm|vitest|biome/);
      const run = spawnSync("bash", [gate], { cwd: root, encoding: "utf8", timeout: 10000 });
      expect(run.status).toBe(1);
      expect(run.stdout).toContain("ERR_ASSERTION");
      expect(discoverTestFile("src/total.mjs")).toBe("src/total.test.mjs");
    } finally { process.chdir(previous); fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("rejects a phase label masquerading as a task gate before artifact application", () => {
    expect(() => validateTestGenerationIntents([
      { action: "WRITE_FILE", filePath: "src/total.test.mjs", content: "test code" },
      { action: "WRITE_FILE", filePath: "specs/001-native/gap-matrix.md", content: matrix("Phase1") },
    ], "001-native", ".test.mjs")).toThrow(/gate|phase/i);
  });
});
