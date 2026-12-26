/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeTestCommand } from "../engine/test-runner.js";
import { runInlineGate } from "./gate-exec.js";
import { runGate } from "./gate-runner.js";
import * as macSleep from "./mac-sleep.js";

describe("keepMacAwake", () => {
  const child = { on: vi.fn(), unref: vi.fn() };
  const start = vi.fn(() => child);
  const keep = (args: string[], platform: NodeJS.Platform = "darwin") =>
    macSleep.keepMacAwake(args, platform, start as never);
  beforeEach(() => vi.clearAllMocks());

  it("holds idle sleep off until this process ends", () => {
    expect(keep(["--format", "json", "ship", "001", "1"])).toBe(true);
    expect(start).toHaveBeenCalledWith(
      "/usr/bin/caffeinate",
      ["-i", "-w", String(process.pid)],
      { detached: true, stdio: "ignore" },
    );
    expect(child.unref).toHaveBeenCalled();
  });

  it("does nothing for short commands, the daemon or other platforms", () => {
    expect(keep(["status"])).toBe(false);
    expect(keep(["server", "_run"])).toBe(false);
    expect(keep(["ship", "001"], "linux")).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it("does not stop the command when caffeinate cannot start", () => {
    start.mockImplementationOnce(() => {
      throw new Error("EAGAIN");
    });
    expect(keep(["ship"])).toBe(false);
  });
});

describe("parseSleep", () => {
  it("reads the last sleep and wake times", () => {
    expect(
      macSleep.parseSleep(
        "{ sec = 1798319461, usec = 100662 } Sat Dec 26 14:11:01 2026\n{ sec = 1798319874, usec = 565138 } Sat Dec 26 14:17:54 2026\n",
      ),
    ).toEqual({ sleptAt: 1798319461100, wokeAt: 1798319874565 });
  });
  it.each(["", "{ sec = 0, usec = 0 }\n{ sec = 0, usec = 0 }"])(
    "reports no sleep for %j",
    (text) => expect(macSleep.parseSleep(text)).toBeUndefined(),
  );
});

describe("a time limit that fires after a sleep", () => {
  let dir: string;
  let tries: () => number;
  /** Too slow on the first try, then as slow as `later`. */
  const body = (later: string) =>
    `echo x >> tries\nif [ $(wc -l < tries) -eq 1 ]; then sleep 5; fi\n${later}`;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-sleep-"));
    tries = () =>
      fs.readFileSync(path.join(dir, "tries"), "utf8").trim().split("\n")
        .length;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const slept = (ms: number | undefined) =>
    vi.spyOn(macSleep, "sleptSince").mockReturnValue(ms);
  const file = (script: string) => {
    const gate = path.join(dir, "gate.sh");
    fs.writeFileSync(gate, `#!/bin/bash\n${script}\n`, { mode: 0o755 });
    return gate;
  };
  const runners = {
    "inline gate": async (script: string) => runInlineGate(script, dir, 700),
    "script gate": (script: string) =>
      runGate(file(script), { cwd: dir, timeoutMs: 700 }),
  };

  describe.each(Object.entries(runners))("%s", (_name, run) => {
    it("runs once more and uses that result", async () => {
      slept(900_000);
      expect(await run(body("exit 0"))).toMatchObject({ passed: true });
      expect(tries()).toBe(2);
    });
    it("names the sleep when the second run stops too", async () => {
      slept(900_000);
      const result = await run(body("sleep 5"));
      expect(result).toMatchObject({ timedOut: true, exitCode: 124 });
      expect(result.output.split("\n")[0]).toContain(
        "slept for at least 900 s",
      );
      expect(tries()).toBe(2);
    });
    it("does not run again without a sleep", async () => {
      slept(undefined);
      expect(await run(body("exit 0"))).toMatchObject({ timedOut: true });
      expect(tries()).toBe(1);
    });
  });

  it("reruns a stopped test command once", () => {
    slept(900_000);
    const script = file(body('echo "Tests  3 passed (3)"'));
    const result = executeTestCommand(script, { cwd: dir, timeout: 700 });
    expect(result.interruption).toBeUndefined();
    expect(result.passed).toBe(3);
    expect(tries()).toBe(2);
  });

  it("names the sleep when the test command stops twice", () => {
    slept(900_000);
    const result = executeTestCommand(file(body("sleep 5")), {
      cwd: dir,
      timeout: 700,
    });
    expect(result.interruption?.kind).toBe("timeout");
    expect(result.executionError).toContain("slept for at least 900 s");
    expect(tries()).toBe(2);
  });
});
