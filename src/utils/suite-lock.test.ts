/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUITE_LOCK_ENV, withSuiteLock } from "./suite-lock.js";

describe("machine-wide suite lock", () => {
  let home: string;
  const lock = () => path.join(home, "repo-suite.lock");
  const opts = (onWait = vi.fn()) => ({ dir: home, pollMs: 10, onWait });
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-suite-lock-"));
    vi.stubEnv(SUITE_LOCK_ENV, "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("runs one suite at a time and says who it waits for", async () => {
    let running = 0;
    let most = 0;
    const onWait = vi.fn();
    const job = () =>
      withSuiteLock("/repo/a", opts(onWait), async () => {
        most = Math.max(most, ++running);
        await new Promise((r) => setTimeout(r, 40));
        running--;
      });
    await Promise.all([job(), job(), job()]);
    expect(most).toBe(1);
    expect(onWait).toHaveBeenCalledWith(
      expect.objectContaining({ pid: process.pid, label: "/repo/a" }),
    );
    expect(fs.existsSync(lock())).toBe(false);
  });
  it("releases after a failure", async () => {
    await expect(
      withSuiteLock("x", opts(), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(fs.existsSync(lock())).toBe(false);
  });
  it("takes over from a dead process and from a reused process ID", async () => {
    const child = spawn("true");
    await new Promise((r) => child.once("close", r));
    for (const pid of [child.pid, process.pid]) {
      fs.writeFileSync(
        lock(),
        JSON.stringify({ pid, started: "long ago", label: "gone" }),
      );
      expect(await withSuiteLock("x", opts(), async (held) => held)).toBe(true);
    }
  });
  it("does not wait inside a suite that already holds the lock", async () => {
    vi.stubEnv(SUITE_LOCK_ENV, "1");
    expect(await withSuiteLock("x", opts(), async (held) => held)).toBe(false);
  });
  it("runs without the lock when the folder is unusable", async () => {
    const dir = path.join(home, "file");
    fs.writeFileSync(dir, "");
    expect(
      await withSuiteLock("x", { ...opts(), dir }, async (held) => held),
    ).toBe(false);
  });
});
