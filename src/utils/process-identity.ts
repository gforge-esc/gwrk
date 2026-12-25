/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import { spawnSync } from "node:child_process";

/**
 * When a process started, or "" if it is gone. Together with the process ID
 * this tells a lock's owner apart from a later process with the same ID.
 */
export function processStart(pid: number): string {
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  });
  return String(result?.stdout ?? "").trim();
}
