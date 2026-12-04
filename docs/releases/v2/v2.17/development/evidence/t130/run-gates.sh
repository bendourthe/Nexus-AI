#!/usr/bin/env bash
# v2.17.0 T130: run every canonical gate sequentially (suites contend for CPU when run together),
# one log per step and a summary of exit codes. Usage: run-gates.sh <repo> <outDir>
set -uo pipefail
repo="${1:?repo}"
out="${2:?outDir}"
mkdir -p "$out"
summary="$out/summary.tsv"
printf 'step\texit\tseconds\n' > "$summary"

step() {
  local name="$1"; shift
  local dir="$1"; shift
  local start end code
  start=$(date +%s)
  ( cd "$dir" && "$@" ) > "$out/$name.log" 2>&1
  code=$?
  end=$(date +%s)
  printf '%s\t%s\t%s\n' "$name" "$code" "$((end - start))" >> "$summary"
}

step root-lint "$repo" npm run lint --silent
step root-tsc "$repo" npx tsc -b --pretty false
step root-nexus-check "$repo" npm run check --silent
step root-architecture "$repo" npm run check-architecture --silent
step root-security-ssot "$repo" npm run security:check --silent
step root-naming "$repo" npm run check:naming --silent
step root-docs-layout "$repo" npm run check:docs-layout --silent
step root-handbooks "$repo" npm run docs:handbooks:check --silent
step root-plan-scope "$repo" npm run check:plan-scope --silent
step root-vitest-coverage "$repo" npx vitest run --config configs/vitest.config.ts --coverage --reporter=dot
step desktop-lint "$repo/desktop" npm run lint --silent
step desktop-typecheck "$repo/desktop" npm run typecheck --silent
step desktop-vitest-coverage "$repo/desktop" npx vitest run --config vitest.config.ts --coverage --reporter=dot
step python-runtimes "$repo" python -m pytest tests/python -q
step python-installer "$repo/scripts/installer" python -m pytest -q --cov=src/nexus_installer --cov-branch
step rust-test "$repo/desktop/src-tauri" cargo test --lib --quiet
step rust-clippy "$repo/desktop/src-tauri" cargo clippy --lib --quiet
echo "done" >> "$summary"
