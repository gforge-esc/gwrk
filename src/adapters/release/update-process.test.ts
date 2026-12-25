/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { runStep } from "./update-process.js";

const options = (
  signal = new AbortController().signal,
  timeoutMs = 10_000,
) => ({
  cwd: process.cwd(),
  env: process.env,
  timeoutMs,
  maxOutput: 1000,
  signal,
});
const running = (seconds: string) =>
  spawnSync("ps", ["-axo", "command"], { encoding: "utf8" })
    .stdout.split("\n")
    .some((line) => line.trim() === `sleep ${seconds}`);

describe("update steps", () => {
  it("returns output and explains a failure", async () => {
    expect(await runStep("echo", ["hi"], options())).toBe("hi\n");
    await expect(
      runStep("sh", ["-c", "echo why >&2; exit 3"], options()),
    ).rejects.toThrow(/Command failed: sh[\s\S]*why/);
    await expect(runStep("no-such-gwrk", [], options())).rejects.toThrow(
      "ENOENT",
    );
    await expect(runStep("yes", [], options())).rejects.toThrow(
      "Too much output",
    );
  });
  it("stops the whole process group on cancel and on timeout", async () => {
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 200);
    await expect(
      runStep("sh", ["-c", "sleep 97.31 & wait"], options(cancel.signal)),
    ).rejects.toMatchObject({ exitCode: 130 });
    await expect(
      runStep(
        "sh",
        ["-c", "sleep 97.32 & wait"],
        options(new AbortController().signal, 200),
      ),
    ).rejects.toThrow("Timed out after 0.2 seconds");
    expect(running("97.31") || running("97.32")).toBe(false);
  });
});
