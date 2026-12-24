/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInlineGate, runTaskGate } from "./gate-exec.js";
import { gateTimeoutMs, outputTail } from "./gate-limit.js";
import { runGate } from "./gate-runner.js";

describe("gate time limit", () => {
  let dir: string;

  const configure = (gate?: unknown) =>
    fs.writeFileSync(
      path.join(dir, ".gwrkrc.json"),
      JSON.stringify({ project: { name: "fixture" }, gate }),
    );
  const writeGate = (body: string) => {
    fs.mkdirSync(path.join(dir, "gates"), { recursive: true });
    const file = path.join(dir, "gates", "T001-gate.sh");
    fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    return file;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-gate-limit-"));
    vi.stubEnv("GWRK_HOME", path.join(dir, "home"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("defaults to 120 s with no config file and with no gate block", () => {
    expect(gateTimeoutMs(dir)).toBe(120_000);
    configure();
    expect(gateTimeoutMs(dir)).toBe(120_000);
  });

  it("reads gate.timeoutSeconds", () => {
    configure({ timeoutSeconds: 300 });
    expect(gateTimeoutMs(dir)).toBe(300_000);
  });

  it.each([0, -1, 1.5, "300", 2_147_484])("rejects %s", (timeoutSeconds) => {
    configure({ timeoutSeconds });
    expect(() => gateTimeoutMs(dir)).toThrow(/timeoutSeconds/);
  });

  it("reports an inline gate timeout with exit 124 and the last output line", () => {
    configure({ timeoutSeconds: 1 });
    const r = runInlineGate("set -e\necho first\necho last-line\nsleep 5", dir);
    expect(r).toMatchObject({ passed: false, timedOut: true, exitCode: 124 });
    expect(r.output.split("\n")[0]).toBe(
      "TIMEOUT after 1 s (gate.timeoutSeconds in .gwrkrc.json). Last output: last-line",
    );
    expect(r.offendingLine).toBeUndefined();
  });

  it("reports a script-file gate timeout through both gate entry points", async () => {
    configure({ timeoutSeconds: 1 });
    const file = writeGate("echo from-file\nsleep 5");
    const [direct, task] = await Promise.all([
      runGate(file, { cwd: dir }),
      runTaskGate({ id: "T001" }, { featureDir: dir, cwd: dir }),
    ]);
    for (const r of [direct, task]) {
      expect(r).toMatchObject({ passed: false, timedOut: true, exitCode: 124 });
      expect(r.output).toMatch(/^TIMEOUT after 1 s .*Last output: from-file/);
    }
  });

  it("does not call an ordinary failure or a full buffer a timeout", () => {
    const failed = runInlineGate("echo no\nexit 3", dir);
    expect(failed.timedOut).toBeUndefined();
    expect(failed.exitCode).toBe(3);
    const full = runInlineGate(
      "yes | head -c 200000",
      dir,
      5000,
      undefined,
      undefined,
      1000,
    );
    expect(full.passed).toBe(false);
    expect(full.timedOut).toBeUndefined();
  });

  it("keeps the end of long output and counts what it dropped", () => {
    expect(outputTail("short")).toBe("short");
    expect(outputTail(`${"x".repeat(600)}CAUSE`)).toBe(
      `... (105 characters before)\n${"x".repeat(495)}CAUSE`,
    );
  });
});
