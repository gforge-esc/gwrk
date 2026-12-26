/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeTestCommand } from "./test-runner.js";

const format = { format: "vitest-json" as const };
const ok = (name: string) => `test(${JSON.stringify(name)}, () => {});\n`;
/** Blocks the worker, so Vitest's own test timeout cannot fire. */
const hang = (marker: string) =>
  `import { spawnSync } from "node:child_process";
test("before", () => {});
test("hangs", () => { spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 60000)", ${JSON.stringify(marker)}]); });
test("after", () => {});
`;

describe("stalled Vitest runs", () => {
  let root: string;
  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-stall-")),
    );
    fs.writeFileSync(path.join(root, "package.json"), '{"private":true}');
    fs.symlinkSync(
      path.join(process.cwd(), "node_modules"),
      path.join(root, "node_modules"),
    );
    fs.writeFileSync(
      path.join(root, "vitest.config.mjs"),
      `export default { test: { globals: true, include: ["*.test.js"], pool: "forks", testTimeout: 500, hookTimeout: 500, fileParallelism: false,
        sequence: { sequencer: class { async sort(f) { return [...f].sort((a, b) => a.moduleId < b.moduleId ? -1 : 1); } async shard(f) { return f; } } } } };`,
    );
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name: string, body: string) =>
    fs.writeFileSync(path.join(root, name), body);
  const run = (timeout: number, stallMs?: number, filters: string[] = []) =>
    executeTestCommand(
      "vitest",
      { cwd: root, timeout, env: { ...process.env, CI: "true" } },
      { ...format, vitest: { filters }, stallMs, stallGraceMs: 500 },
    );

  it("stops early, names the stuck test and lists what never ran", () => {
    const marker = `gwrk-stall-${path.basename(root)}`;
    write("a.test.js", ok("one") + ok("two"));
    write("b.test.js", hang(marker));
    write("c.test.js", ok("three"));
    const started = Date.now();
    const result = run(60_000, 3_000);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(result.interruption).toMatchObject({
      kind: "stalled",
      limitMs: 60_000,
      exitStatus: 124,
      stuck: [{ file: path.join(root, "b.test.js") }],
      partial: {
        passed: 2,
        failed: 0,
        rest: [path.join(root, "c.test.js")],
      },
    });
    expect(result.executionError).toMatch(/b\.test\.js, at or after "/);
    expect(result.executionError).toMatch(/signal none/);
    expect(result.executionError).toMatch(/exit status 124/);
    expect(result.executionError).toMatch(/elapsed \d+ s/);
    expect(result.executionError).toMatch(/limit 60 s/);
    // The stuck child must not outlive the run.
    const ps = execFileSync("ps", ["-axo", "command"], { encoding: "utf8" });
    expect(ps).not.toContain(marker);
  });

  it("lets a slow run finish while tests keep completing", () => {
    write(
      "slow.test.js",
      Array.from(
        { length: 12 },
        (_, n) =>
          `test("t${n}", () => new Promise((r) => setTimeout(r, 400)));\n`,
      ).join(""),
    );
    const result = run(60_000, 2_000);
    expect(result.executionError).toBeUndefined();
    expect(result.passed).toBe(12);
  });

  it("does not count time when the whole run was suspended, as in a sleep", () => {
    // Suspends the process that watches for stalls, then lets it continue.
    write(
      "nap.test.js",
      `import { spawn } from "node:child_process";
test("nap", () => new Promise((r) => spawn("sh", ["-c", "kill -STOP " + process.ppid + "; sleep 6; kill -CONT " + process.ppid]).on("exit", r)));
`,
    );
    const result = run(60_000, 2_000);
    expect(result.interruption).toBeUndefined();
  });

  it("reports the overall limit with elapsed time and cleans up", () => {
    write("b.test.js", hang(`gwrk-limit-${path.basename(root)}`));
    const result = run(8_000);
    expect(result.interruption).toMatchObject({
      kind: "timeout",
      limitMs: 8_000,
    });
    expect(result.executionError).toMatch(/elapsed \d+ s, limit 8 s/);
  });
});

describe("interruption details without a Vitest artifact", () => {
  it("names the signal, exit status, elapsed time and limit on a timeout", () => {
    const result = executeTestCommand("sleep 5", { timeout: 200 });
    expect(result.interruption).toMatchObject({
      kind: "timeout",
      signal: "SIGKILL",
      limitMs: 200,
    });
    expect(result.executionError).toMatch(
      /signal SIGKILL, exit status none, elapsed \S+ s, limit 0\.2 s/,
    );
  });
  it("marks an outside kill", () => {
    const result = executeTestCommand("kill -TERM $$", { timeout: 5_000 });
    expect(result.interruption).toMatchObject({
      kind: "killed",
      signal: "SIGTERM",
    });
  });
  it("does not call a full output buffer a timeout", () => {
    const result = executeTestCommand("yes | head -c 20000000", {
      timeout: 20_000,
    });
    expect(result.executionError).toMatch(/ENOBUFS/);
    expect(result.interruption).toBeUndefined();
  });
});
