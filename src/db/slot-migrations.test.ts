/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { openDatabase } from "./index.js";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});
it("opens an identical migration inventory without applying new migrations", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "slot-migrations-"));
  roots.push(root);
  const dbPath = path.join(root, "ledger.db");
  const db = openDatabase({ dbPath });
  db.close();
  const verified = openDatabase({ dbPath, migrationMode: "verify-only" });
  verified.close();
  const missing = path.join(root, "missing.db");
  expect(() =>
    openDatabase({ dbPath: missing, migrationMode: "verify-only" }),
  ).toThrow();
  expect(fs.existsSync(missing)).toBe(false);
  const altered = openDatabase({ dbPath });
  altered
    .prepare("UPDATE _migrations SET sha256 = 'changed' WHERE id = 1")
    .run();
  altered.close();
  expect(() => openDatabase({ dbPath, migrationMode: "verify-only" })).toThrow(
    /migration/i,
  );
});
