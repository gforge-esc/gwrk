/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  acquireLedgerLock,
  acquireSharedLedgerLock,
  ledgerLockPath,
} from "./instance-lock.js";
vi.mock("node:child_process", () => ({
  spawnSync: vi.fn(() => ({ status: 0, stderr: "" })),
}));
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
  vi.clearAllMocks();
});
it("uses shared lifetime locking only for the explicit slot API", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "slot-lock-"));
  roots.push(root);
  const dbPath = path.join(root, "ledger.db");
  fs.writeFileSync(dbPath, "fixture");
  const shared = acquireSharedLedgerLock(dbPath, 123);
  expect(spawnSync).toHaveBeenLastCalledWith(
    "flock",
    ["-s", "-n", "-E", "75", "3"],
    expect.anything(),
  );
  expect(fs.readFileSync(ledgerLockPath(dbPath), "utf8")).toBe("");
  shared.release();
  const exclusive = acquireLedgerLock(dbPath, 456);
  expect(spawnSync).toHaveBeenLastCalledWith(
    "flock",
    ["-x", "-n", "-E", "75", "3"],
    expect.anything(),
  );
  expect(fs.readFileSync(ledgerLockPath(dbPath), "utf8")).toBe("456\n");
  exclusive.release();
});
it("rejects a symlinked ledger before shared locking", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "slot-lock-"));
  roots.push(root);
  const target = path.join(root, "target.db");
  fs.writeFileSync(target, "fixture");
  const link = path.join(root, "ledger.db");
  fs.symlinkSync(target, link);
  expect(() => acquireSharedLedgerLock(link, 123)).toThrow(/regular file/);
  expect(spawnSync).not.toHaveBeenCalled();
});
