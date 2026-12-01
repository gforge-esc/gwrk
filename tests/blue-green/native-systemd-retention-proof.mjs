/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

assert.equal(process.platform, "linux", "Native Linux systemd is required");
assert.equal(
  process.getuid(),
  0,
  "Run with sudo and the exact build Node binary",
);
const repository = fileURLToPath(new URL("../../", import.meta.url));
const builtRoot = path.resolve(process.argv[2] ?? repository);
const { createSystemdServicePort } = await import(
  pathToFileURL(
    path.join(builtRoot, "dist/adapters/release/retention-service.js"),
  )
);
const fixture = await fs.mkdtemp("/run/gwrk-retention-proof-");
const unit = `gwrk-retention-proof-${randomUUID()}.service`;
const unitFile = path.join("/run/systemd/system", unit);
const dropin = `${unitFile}.d`;
const marker = path.join(fixture, "unexpected-start");
const run = (binary, args) =>
  execFileSync(binary, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15000,
  });
const getUnit = () => {
  try {
    run("busctl", [
      "--system",
      "--no-pager",
      "--allow-interactive-authorization=no",
      "--timeout=5s",
      "call",
      "org.freedesktop.systemd1",
      "/org/freedesktop/systemd1",
      "org.freedesktop.systemd1.Manager",
      "GetUnit",
      "s",
      unit,
    ]);
    return true;
  } catch (error) {
    assert.match(
      String(error.stderr),
      /not loaded|NoSuchUnit|not found/i,
      "Expected an unloaded fixture, not a bus or authorization failure",
    );
    return false;
  }
};
const waitForGc = async () => {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (!getUnit()) return;
    await sleep(100);
  }
  assert.fail("The inactive fixture did not become unloaded");
};
const assertNeverStarted = async () => {
  const fields = Object.fromEntries(
    run("systemctl", ["show", "--property=ActiveState,MainPID", unit])
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
  assert.equal(fields.ActiveState, "inactive");
  assert.equal(fields.MainPID, "0");
  assert.equal(await fs.stat(marker).catch(() => null), null);
};

let proof;
let dropinCreated = false;
let unitWritten = false;
try {
  await fs.mkdir(dropin);
  dropinCreated = true;
  await fs.mkdir(path.join(fixture, "work"));
  const first = path.join(fixture, "first.env");
  const second = path.join(fixture, "second.env");
  const names = {
    inlineDb: path.join(fixture, "inline.db"),
    firstDb: path.join(fixture, "first.db"),
    dropinDb: path.join(fixture, "dropin.db"),
    finalDb: path.join(fixture, "protected.db"),
    home: path.join(fixture, "home"),
    removed: path.join(fixture, "removed"),
    runtime: path.join(fixture, "runtime"),
    repo: path.join(fixture, "repo with spaces"),
  };
  await fs.writeFile(
    first,
    `GWRK_DB_PATH=${names.firstDb}\nGWRK_PILOT_REPO="${names.repo}"\nPRIVATE_SYNTHETIC_TOKEN=never-log-this\n`,
    { mode: 0o600 },
  );
  await fs.writeFile(
    second,
    `GWRK_DB_PATH=${names.finalDb}\nGWRK_RUNTIME_DIR=${names.runtime}\n`,
    { mode: 0o600 },
  );
  await fs.writeFile(
    unitFile,
    `[Unit]\nDescription=Owned inactive retention fixture\nCollectMode=inactive-or-failed\n[Service]\nType=oneshot\nUser=root\nGroup=root\nWorkingDirectory=${fixture}/work\nExecStart=/usr/bin/touch ${marker}\nEnvironment=GWRK_DB_PATH=${names.inlineDb} GWRK_DIR=${names.removed}\nEnvironmentFile=${first}\n`,
    { flag: "wx" },
  );
  unitWritten = true;
  await fs.writeFile(
    path.join(dropin, "override.conf"),
    `[Service]\nEnvironment=GWRK_DB_PATH=${names.dropinDb} GWRK_HOME=${names.home}\nEnvironmentFile=${second}\nEnvironmentFile=-${fixture}/optional-missing.env\nUnsetEnvironment=GWRK_DIR "GWRK_RUNTIME_DIR=${names.runtime}"\n`,
  );
  run("systemctl", ["daemon-reload"]);
  for (let iteration = 0; iteration < 5; iteration++) {
    await waitForGc();
    const result = await createSystemdServicePort({
      unit,
      releaseRoot: fixture,
    }).discover();
    assert.deepEqual(result.releases, []);
    for (const expected of [
      names.finalDb,
      names.home,
      names.repo,
      path.join(fixture, "work"),
    ]) {
      assert.ok(result.configuredPaths.includes(expected));
    }
    for (const excluded of [
      names.inlineDb,
      names.firstDb,
      names.dropinDb,
      names.removed,
      names.runtime,
    ]) {
      assert.ok(!result.configuredPaths.includes(excluded));
    }
    assert.ok(!JSON.stringify(result).includes("never-log-this"));
    await assertNeverStarted();
  }
  proof = {
    ok: true,
    initiallyUnloaded: true,
    discoveryIterations: 5,
    configuredPathsProtected: true,
    environmentPrecedence: true,
    targetRemainedInactive: true,
    targetNeverStarted: true,
  };
} finally {
  if (unitWritten) await fs.rm(unitFile);
  if (dropinCreated) await fs.rm(dropin, { recursive: true });
  if (unitWritten || dropinCreated) run("systemctl", ["daemon-reload"]);
  await fs.rm(fixture, { recursive: true, force: true });
}
console.log(JSON.stringify({ ...proof, fixturesRemoved: true }));
