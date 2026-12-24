/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { gwrkRuntimeDir } from "../adapters/config/paths.js";

/** Set for the suite's own processes, so a nested gwrk does not wait on its parent. */
export const SUITE_LOCK_ENV = "GWRK_SUITE_LOCK_HELD";

export interface SuiteLockOwner {
  pid: number;
  /** process start time, which tells a reused process ID apart */
  started: string;
  label: string;
}

interface SuiteLockOptions {
  dir?: string;
  pollMs?: number;
  /** called once for each owner this process waits for */
  onWait?: (owner: SuiteLockOwner) => void;
}

function processStart(pid: number): string {
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  });
  return String(result?.stdout ?? "").trim();
}

function readOwner(file: string): SuiteLockOwner | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as SuiteLockOwner;
  } catch {
    return undefined;
  }
}

/** Link a complete file into place, so a reader never sees a partial owner. */
function tryAcquire(file: string, owner: SuiteLockOwner): boolean {
  const draft = `${file}.${owner.pid}.${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(draft, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
  try {
    fs.linkSync(draft, file);
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    fs.rmSync(draft, { force: true });
  }
}

/**
 * Run one repo-wide test suite at a time on this machine. Parallel ships
 * otherwise compete for the CPU and slow each other past their limits.
 * `job` gets false when it runs without the lock: inside a suite that already
 * holds it, or when the lock file cannot be used.
 */
export async function withSuiteLock<T>(
  label: string,
  options: SuiteLockOptions,
  job: (held: boolean) => Promise<T>,
): Promise<T> {
  if (process.env[SUITE_LOCK_ENV]) return job(false);
  const owner = { pid: process.pid, started: "", label };
  let file: string;
  let waitedFor = "";
  try {
    const dir = options.dir ?? gwrkRuntimeDir();
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, "repo-suite.lock");
    owner.started = processStart(process.pid);
    while (!tryAcquire(file, owner)) {
      const current = readOwner(file);
      if (!current) {
        // Released between the two calls. An unreadable file is left behind.
        if (fs.existsSync(file) && !readOwner(file)) fs.rmSync(file);
        continue;
      }
      if (processStart(current.pid) !== current.started) {
        // Dead owner. Leave the file alone if another waiter replaced it.
        const latest = readOwner(file);
        if (latest?.pid === current.pid && latest.started === current.started) {
          fs.rmSync(file, { force: true });
        }
        continue;
      }
      const id = `${current.pid} ${current.label}`;
      if (id !== waitedFor) options.onWait?.(current);
      waitedFor = id;
      await new Promise((resolve) =>
        setTimeout(resolve, options.pollMs ?? 2_000),
      );
    }
  } catch {
    return job(false);
  }
  try {
    return await job(true);
  } finally {
    fs.rmSync(file, { force: true });
  }
}
