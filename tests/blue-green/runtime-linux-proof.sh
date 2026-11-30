#!/bin/sh
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

set -eu
proof_root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
proof_context=$(mktemp -d)
trap 'rm -rf "$proof_context"' EXIT HUP INT TERM
mkdir -p "$proof_context/tests/blue-green"
cp "$proof_root/package.json" "$proof_root/pnpm-lock.yaml" "$proof_root/pnpm-workspace.yaml" "$proof_context/"
cp -R "$proof_root/dist" "$proof_context/dist"
cp "$proof_root"/tests/blue-green/runtime-linux-proof*.mjs "$proof_context/tests/blue-green/"
cp "$proof_root/tests/blue-green/runtime-linux-proof.Dockerfile" "$proof_context/Dockerfile"
docker build --tag gwrk-runtime-linux-proof "$proof_context"
docker run --rm --network none gwrk-runtime-linux-proof
