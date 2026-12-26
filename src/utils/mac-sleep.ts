/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync, spawn } from "node:child_process";
import { warnCli } from "../adapters/cli/output-scope.js";

/** Commands that run tests, gates or agents, so they must outlast idle sleep. */
const LONG_COMMANDS = ["define", "gate", "harvest", "ship", "tasks", "test"];

/**
 * Stop a Mac from going to sleep when idle while this process runs. The screen
 * can still turn off. Closing the lid still sleeps the Mac, so callers also
 * check `sleptSince` before they trust a time limit.
 */
export function keepMacAwake(
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  start: typeof spawn = spawn,
): boolean {
  if (platform !== "darwin") return false;
  if (!args.some((arg) => LONG_COMMANDS.includes(arg))) return false;
  try {
    // `-w` releases the hold when this process ends, even after a crash.
    const child = start(
      "/usr/bin/caffeinate",
      ["-i", "-w", String(process.pid)],
      { detached: true, stdio: "ignore" },
    );
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Read `sysctl -n kern.sleeptime kern.waketime`, one `{ sec, usec }` a line. */
export function parseSleep(
  text: string,
): { sleptAt: number; wokeAt: number } | undefined {
  const times = [...text.matchAll(/sec = (\d+), usec = (\d+)/g)].map(
    ([, sec, usec]) => Number(sec) * 1000 + Math.floor(Number(usec) / 1000),
  );
  if (times.length !== 2 || times[0] === 0) return undefined;
  return { sleptAt: times[0], wokeAt: times[1] };
}

/**
 * How long the Mac's last sleep took, if it ended after `startedAt`. An earlier
 * sleep in the same period is not counted. Undefined on other platforms.
 */
export function sleptSince(startedAt: number): number | undefined {
  if (process.platform !== "darwin") return undefined;
  try {
    const last = parseSleep(
      execFileSync(
        "/usr/sbin/sysctl",
        ["-n", "kern.sleeptime", "kern.waketime"],
        { encoding: "utf8", timeout: 5_000 },
      ),
    );
    if (!last || last.wokeAt <= startedAt || last.wokeAt <= last.sleptAt)
      return undefined;
    return last.wokeAt - Math.max(last.sleptAt, startedAt);
  } catch {
    return undefined;
  }
}

export function describeSleep(ms: number): string {
  return `The Mac slept for at least ${Math.max(1, Math.round(ms / 1000))} s during this run`;
}

/** Say why a stopped step runs again. */
export function logSleepRerun(ms: number): void {
  warnCli(`  ⚠ ${describeSleep(ms)}, so it runs once more`);
}
