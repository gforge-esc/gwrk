#!/usr/bin/env bash
set -euo pipefail
feature_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
printf '%s\n' 'gwrk hosted write acceptance' | cmp - "$feature_dir/result.txt"
