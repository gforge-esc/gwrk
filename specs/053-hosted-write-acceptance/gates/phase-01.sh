#!/usr/bin/env bash
set -euo pipefail
feature_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
printf '%s\n' 'gwrk hosted write acceptance' | cmp - "$feature_dir/result.txt"

repo_root="$(git -C "$feature_dir" rev-parse --show-toplevel)"
tracked_pyc="$(git -C "$repo_root" ls-files -- '*.pyc' '*__pycache__*')"
if [ -n "$tracked_pyc" ]; then
  printf 'unexpected tracked Python bytecode:\n%s\n' "$tracked_pyc" >&2
  exit 1
fi

if git -C "$repo_root" rev-parse --verify origin/develop >/dev/null 2>&1; then
  outside="$({
    git -C "$repo_root" diff --name-only origin/develop
    git -C "$repo_root" diff --cached --name-only origin/develop
  } | grep -v '^specs/053-hosted-write-acceptance/' || true)"
  if [ -n "$outside" ]; then
    printf 'unexpected changes outside specs/053-hosted-write-acceptance/:\n%s\n' "$outside" >&2
    exit 1
  fi
fi
