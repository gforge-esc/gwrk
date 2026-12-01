/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  readReleaseInventory,
  sha256,
} from "/candidate/dist/adapters/release/inventory.js";
import { validateReleaseManifest } from "/candidate/dist/domain/release-packaging.js";
import { packRelease } from "/candidate/scripts/release/build-linux-release.mjs";

const candidate = "/candidate";
const proofRoot = await fs.mkdtemp(
  path.join(process.env.GWRK_NATIVE_PROOF_TMP ?? "/tmp", "gwrk-native-stage-"),
);
const releaseRoot = path.join(proofRoot, "installation");
const archives = path.join(proofRoot, "archives");
await fs.mkdir(archives, { recursive: true });
const pkg = JSON.parse(
  await fs.readFile(path.join(candidate, "package.json"), "utf8"),
);
const archive = path.join(archives, `gwrk-${pkg.version}.tgz`);
await packRelease(candidate, archive, proofRoot);
assert.ok(
  execFileSync("tar", ["-tzf", archive], { encoding: "utf8" })
    .split("\n")
    .includes("package/deploy/blue-green/README.md"),
  "the installer proof must include npm's deployment README",
);
const manifest = validateReleaseManifest({
  version: pkg.version,
  commitSha: "0".repeat(40),
  builtAt: new Date().toISOString(),
  nodeVersion: process.versions.node,
  nodeAbi: process.versions.modules,
  platform: process.platform,
  arch: process.arch,
  tarballSha256: await sha256(archive),
  ...(await readReleaseInventory(candidate)),
});
assert.ok(manifest.ok, manifest.ok ? "" : manifest.errors.join("\n"));
const manifestPath = path.join(archives, "release-manifest.json");
await fs.writeFile(manifestPath, JSON.stringify(manifest.value));
for (const version of ["0.0.1", "0.0.2"]) {
  const directory = path.join(releaseRoot, "releases", version);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(
    path.join(directory, "release-manifest.json"),
    JSON.stringify({
      ...manifest.value,
      version,
    }),
  );
  await fs.writeFile(
    path.join(directory, "preserved-receipt"),
    `synthetic ${version}`,
  );
}
await fs.symlink("releases/0.0.2", path.join(releaseRoot, "current"));
await fs.symlink("releases/0.0.1", path.join(releaseRoot, "previous"));
const pointers = async () => ({
  current: await fs.readlink(path.join(releaseRoot, "current")),
  previous: await fs.readlink(path.join(releaseRoot, "previous")),
});
const before = await pointers();
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GWRK_STAGE_ONLY: "1",
  GWRK_SYSTEMD_UNIT: "none",
  CI: "true",
};
const installer = path.join(
  candidate,
  "deploy/linux-runner/install-release.sh",
);
const args = [installer, archive, manifestPath, releaseRoot];
const missingDigest = spawnSync("bash", args, {
  env,
  encoding: "utf8",
  timeout: 10000,
});
assert.match(missingDigest.stderr, /\.tgz\.sha256/);
assert.notEqual(
  missingDigest.status,
  0,
  "missing archive digest must fail closed",
);
assert.deepEqual(await pointers(), before);
await assert.rejects(fs.stat(path.join(releaseRoot, "releases", pkg.version)));
await fs.writeFile(
  `${archive}.sha256`,
  `${manifest.value.tarballSha256}  ${path.basename(archive)}\n`,
);
const unapproved = path.join(proofRoot, "unapproved");
await fs.mkdir(unapproved);
execFileSync("tar", ["-xf", archive, "-C", unapproved]);
await fs.writeFile(
  path.join(unapproved, "package/deploy/blue-green/not-approved.md"),
  "unapproved",
);
const unapprovedArchive = path.join(archives, "gwrk-unapproved.tgz");
execFileSync("tar", ["-czf", unapprovedArchive, "-C", unapproved, "package"]);
const unapprovedDigest = await sha256(unapprovedArchive);
const unapprovedManifest = path.join(archives, "unapproved-manifest.json");
await fs.writeFile(
  unapprovedManifest,
  JSON.stringify({ ...manifest.value, tarballSha256: unapprovedDigest }),
);
await fs.writeFile(
  `${unapprovedArchive}.sha256`,
  `${unapprovedDigest}  ${path.basename(unapprovedArchive)}\n`,
);
const rejectedPath = spawnSync(
  "bash",
  [installer, unapprovedArchive, unapprovedManifest, releaseRoot],
  { env, encoding: "utf8", timeout: 10000 },
);
assert.notEqual(rejectedPath.status, 0);
assert.match(
  rejectedPath.stderr,
  /Release archive contains an unexpected path/,
);
assert.deepEqual(await pointers(), before);
await assert.rejects(fs.stat(path.join(releaseRoot, "releases", pkg.version)));
const installOutput = execFileSync("bash", args, {
  env,
  encoding: "utf8",
  timeout: 180000,
});
assert.match(installOutput, /Staged gwrk/);
assert.deepEqual(await pointers(), before);
const installed = path.join(releaseRoot, "releases", pkg.version);
const { verifyInstalledRelease } = await import(
  pathToFileURL(path.join(installed, "dist/adapters/release/inventory.js")).href
);
const verified = await verifyInstalledRelease(installed);
assert.equal(verified.version, pkg.version);
const nativeResult = execFileSync(
  process.execPath,
  [
    "--input-type=module",
    "-e",
    `
  import Database from 'better-sqlite3';
  const db = new Database(':memory:');
  if (db.prepare('SELECT 37 AS result').get().result !== 37) process.exit(1);
  db.close();
`,
  ],
  { cwd: installed, env, encoding: "utf8", timeout: 10000 },
);
assert.equal(nativeResult, "");
assert.equal(
  execFileSync(process.execPath, ["dist/cli.js", "--version"], {
    cwd: installed,
    env,
    encoding: "utf8",
    timeout: 10000,
  }).trim(),
  pkg.version,
);
assert.deepEqual(await pointers(), before);
for (const version of ["0.0.1", "0.0.2"]) {
  assert.equal(
    await fs.readFile(
      path.join(releaseRoot, "releases", version, "preserved-receipt"),
      "utf8",
    ),
    `synthetic ${version}`,
  );
}
console.log(
  JSON.stringify({
    ok: true,
    proof:
      "real native Linux installer stage-only preserves both release pointers and receipts, rejects missing digest, verifies installed inventory and native SQLite",
    version: pkg.version,
    platform: process.platform,
    arch: process.arch,
    nodeAbi: process.versions.modules,
    pnpm: execFileSync("pnpm", ["--version"], { encoding: "utf8" }).trim(),
  }),
);
