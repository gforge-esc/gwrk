#!/bin/sh
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

set -eu
proof_root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
source_root=${1:-"$proof_root"}
proof_context=$(mktemp -d)
trap 'rm -rf "$proof_context"' EXIT HUP INT TERM
node --input-type=module - "$source_root" "$proof_context" <<'NODE'
import { cp, mkdir, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
const [, , source, target] = process.argv;
const pkg = JSON.parse(await readFile(path.join(source, "package.json"), "utf8"));
// npm also includes README files beside explicitly selected files. Mirror the
// tracked deployment tree used by the real release build, not only pkg.files.
const deploymentFiles = execFileSync("git", ["ls-files", "-z", "deploy"], { cwd: source, encoding: "utf8" }).split("\0").filter(Boolean);
for (const entry of new Set([...pkg.files, ...deploymentFiles, "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "LICENSE", "README.md", "scripts/release/build-linux-release.mjs"])) {
  if (entry.includes("*") || path.isAbsolute(entry) || entry.split("/").includes("..")) throw new Error("Proof expects explicit package file paths");
  const relative = entry.replace(/\/$/, "");
  await mkdir(path.dirname(path.join(target, relative)), { recursive: true });
  await cp(path.join(source, relative), path.join(target, relative), { recursive: true });
}
NODE
mkdir -p "$proof_context/tests/blue-green"
cp "$proof_root/tests/blue-green/native-installer-proof.mjs" "$proof_context/tests/blue-green/"
cp "$proof_root/tests/blue-green/native-installer-proof.Dockerfile" "$proof_context/Dockerfile"
docker build --tag gwrk-native-installer-proof "$proof_context"
docker run --rm --network none gwrk-native-installer-proof
