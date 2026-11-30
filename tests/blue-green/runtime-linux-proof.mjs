/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { connect } from "node:net";
import { acquireLedgerLock } from "/app/dist/adapters/server/instance-lock.js";
import { openDatabase } from "/app/dist/db/index.js";
const base = "/tmp/gwrk-slot-synthetic";
const expectedVersion = JSON.parse(
  fs.readFileSync("/app/package.json", "utf8"),
).version;
fs.mkdirSync(`${base}/repo`, { recursive: true });
fs.mkdirSync(`${base}/run/blue`, { recursive: true, mode: 0o700 });
fs.mkdirSync(`${base}/run/green`, { recursive: true, mode: 0o700 });
const dbPath = `${base}/ledger.db`;
const db = openDatabase({ dbPath });
db.prepare("INSERT INTO projects(id,name,path) VALUES(?,?,?)").run(
  "synthetic",
  "Preserved Receipt",
  `${base}/repo`,
);
const schema = db.pragma("schema_version", { simple: true });
const inventory = JSON.stringify(
  db.prepare("SELECT name,sha256 FROM _migrations ORDER BY name").all(),
);
const children = [];
const command = (color, action, deadlineMs = 2000) =>
  new Promise((resolve, reject) => {
    const s = connect(`${base}/run/${color}/deploy.sock`);
    let text = "";
    s.on("connect", () =>
      s.write(`${JSON.stringify({ action, deadlineMs })}\n`),
    );
    s.on("data", (chunk) => {
      text += chunk;
    });
    s.on("end", () => resolve(JSON.parse(text)));
    s.on("error", reject);
  });
async function waitFor(color) {
  for (let n = 0; n < 100; n++) {
    try {
      return await command(color, "status");
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`startup deadline ${color}`);
}
try {
  for (const [color, port] of [
    ["blue", "18790"],
    ["green", "18791"],
  ]) {
    const fd = fs.openSync(`${base}/${color}.log`, "w");
    const child = spawn(
      process.execPath,
      ["/app/tests/blue-green/runtime-linux-proof-process.mjs"],
      {
        env: {
          PATH: process.env.PATH,
          HOME: `${base}/home`,
          GWRK_HOME: `${base}/home`,
          GWRK_DB_PATH: dbPath,
          GWRK_RUNTIME_DIR: `${base}/run/${color}`,
          GWRK_DEPLOY_SLOT: color,
          GWRK_LISTEN_PORT: port,
          GWRK_PILOT_MODE: "true",
        },
        stdio: ["ignore", fd, fd],
      },
    );
    children.push(child);
    fs.closeSync(fd);
  }
  for (const color of ["blue", "green"]) {
    const status = await waitFor(color);
    assert.equal(status.state, "standby");
    assert.equal(status.slot, color);
    assert.equal(status.version, expectedVersion);
    assert.equal(status.ownsEffects, false);
    assert.equal(
      fs.statSync(`${base}/run/${color}/deploy.sock`).mode & 0o777,
      0o600,
    );
  }
  for (const table of [
    "dispatch_operations",
    "harvest_operations",
    "notification_outbox",
  ])
    assert.equal(
      db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count,
      0,
    );
  assert.equal(db.pragma("schema_version", { simple: true }), schema);
  assert.equal(
    JSON.stringify(
      db.prepare("SELECT name,sha256 FROM _migrations ORDER BY name").all(),
    ),
    inventory,
  );
  assert.ok(!fs.existsSync(`${base}/work-started`));
  assert.throws(() => acquireLedgerLock(dbPath, process.pid));
  assert.equal((await command("blue", "promote")).state, "active");
  for (let n = 0; n < 100 && !fs.existsSync(`${base}/work-started`); n++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(`${base}/work-started`));
  const timeout = await command("blue", "drain", 20);
  assert.equal(timeout.ok, false);
  assert.equal(timeout.ownsEffects, true);
  assert.equal(timeout.error, "drain_deadline");
  for (
    let n = 0;
    n < 100 && (await command("blue", "status")).state !== "active";
    n++
  )
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await command("blue", "status")).state, "active");
  assert.ok(
    !fs.existsSync(`${base}/work-finished`),
    "drain timeout must not cancel the in-flight harvest",
  );

  const denied = await command("green", "promote");
  assert.equal(denied.ok, false);
  assert.equal(denied.state, "standby");
  const response = await fetch("http://127.0.0.1:18791/api/dispatch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("x-gwrk-deploy-slot"), "green");
  assert.equal(response.headers.get("x-gwrk-release"), expectedVersion);
  fs.writeFileSync(`${base}/release-work`, "complete synthetic harvest");
  assert.equal((await command("blue", "drain")).state, "drained");
  assert.ok(fs.existsSync(`${base}/work-finished`));
  assert.equal((await command("green", "promote")).state, "active");
  assert.equal((await command("blue", "status")).ownsEffects, false);
  assert.equal((await command("green", "status")).ownsEffects, true);
  assert.equal((await command("green", "drain")).state, "drained");
  assert.equal((await command("blue", "resume")).state, "active");
  assert.equal(
    db.prepare("SELECT name FROM projects WHERE id=?").get("synthetic").name,
    "Preserved Receipt",
  );
  assert.equal(db.pragma("schema_version", { simple: true }), schema);
  assert.equal((await command("blue", "drain")).state, "drained");
  console.log(
    JSON.stringify({
      ok: true,
      proof:
        "two Linux slot processes, shared lifetime ledger, exclusive effects, standby fence, timeout preserves in-flight harvest and effects ownership, handoff, rollback, preserved durable receipt",
      version: (await command("blue", "status")).version,
    }),
  );
} catch (error) {
  for (const color of ["blue", "green"]) {
    const log = `${base}/${color}.log`;
    if (fs.existsSync(log)) console.error(fs.readFileSync(log, "utf8"));
  }
  throw error;
} finally {
  for (const child of children) child.kill("SIGTERM");
  await Promise.all(
    children.map(
      (child) =>
        new Promise((resolve) => {
          child.once("exit", resolve);
          setTimeout(() => {
            if (child.exitCode === null) child.kill("SIGKILL");
            resolve();
          }, 5000).unref();
        }),
    ),
  );
  db.close();
}
