#!/usr/bin/env bash
set -euo pipefail
feature_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
repo_root="$(cd -- "$feature_dir/../.." && pwd)"
printf '%s\n' 'gwrk hosted write acceptance' | cmp - "$feature_dir/result.txt"
expected="$(node --input-type=module -e 'import {readFileSync} from "node:fs"; process.stdout.write(JSON.parse(readFileSync(process.argv[1], "utf8")).version);' "$repo_root/package.json")"
actual="$(gwrk --version)"
if [[ "$actual" != "$expected" ]]; then
  printf 'Installed CLI version %s does not match project version %s\n' "$actual" "$expected" >&2
  exit 1
fi
printf '%s\n' 'gwrk hosted unattended acceptance' | cmp - "$feature_dir/post-release-result.txt"
