/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it("preserves bootstrap quiescence, schema compatibility, auth and recovery boundaries", () => {
  const result = spawnSync("python3", ["deploy/blue-green/test_bootstrap.py"], {
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
});
