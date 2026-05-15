#!/usr/bin/env bash
# install-pr-1412.sh — build @livekit/agents-plugin-google from PR #1412 source
#
# PR #1412 added toolBehavior: NON_BLOCKING + toolResponseScheduling: WHEN_IDLE
# to @livekit/agents-plugin-google. These features were merged one day after
# @livekit/agents-plugin-google@1.4.0 was published, so they are not yet on npm.
#
# This script clones the agents-js repo, checks out the PR #1412 merge commit,
# builds @livekit/agents (needed as a build dep for the google plugin), then
# builds the google plugin, and places everything at:
#   ./vendor/agents-js-1412/plugins/google
# so that package.json's file: reference resolves correctly.
#
# Idempotent: safe to re-run. If the vendor dir already exists with the correct
# commit checked out and dist/ is present, nothing is done.
#
# Prerequisites: git, node (>=20), pnpm
#
# Usage:
#   bash scripts/install-pr-1412.sh
#   # then: pnpm install

set -euo pipefail

REPO_URL="https://github.com/livekit/agents-js"
TARGET_COMMIT="7ab3aee26fdc92c78c40a05f095939d84ffb5961"

# Resolve paths relative to the repo root (one level above scripts/)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
VENDOR_DIR="${REPO_ROOT}/vendor/agents-js-1412"
PLUGIN_DIR="${VENDOR_DIR}/plugins/google"

echo "==> install-pr-1412.sh"
echo "    Target commit: ${TARGET_COMMIT}"
echo "    Vendor dir:    ${VENDOR_DIR}"
echo ""

# ------------------------------------------------------------------
# Check if already done
# ------------------------------------------------------------------
if [ -d "${PLUGIN_DIR}/dist" ]; then
  CURRENT_COMMIT=""
  if [ -d "${VENDOR_DIR}/.git" ]; then
    CURRENT_COMMIT=$(git -C "${VENDOR_DIR}" rev-parse HEAD 2>/dev/null || echo "")
  fi

  if [ "${CURRENT_COMMIT}" = "${TARGET_COMMIT}" ]; then
    echo "==> Already at commit ${TARGET_COMMIT} and dist/ exists. Nothing to do."
    echo ""
    echo "Next step: run 'pnpm install' in the repo root."
    exit 0
  else
    echo "==> Vendor dir exists but commit mismatch (found: ${CURRENT_COMMIT:-unknown}). Re-cloning."
    rm -rf "${VENDOR_DIR}"
  fi
fi

# ------------------------------------------------------------------
# Check prerequisites
# ------------------------------------------------------------------
if ! command -v git &>/dev/null; then
  echo "ERROR: git not found." >&2; exit 1
fi
if ! command -v node &>/dev/null; then
  echo "ERROR: node not found. Install Node.js 20+." >&2; exit 1
fi
if ! command -v pnpm &>/dev/null; then
  echo "ERROR: pnpm not found. Install it with: npm install -g pnpm" >&2; exit 1
fi

# ------------------------------------------------------------------
# Clone
# ------------------------------------------------------------------
mkdir -p "${REPO_ROOT}/vendor"

echo "==> Cloning ${REPO_URL} ..."
git clone "${REPO_URL}" "${VENDOR_DIR}"

echo "==> Checking out commit ${TARGET_COMMIT} ..."
git -C "${VENDOR_DIR}" checkout "${TARGET_COMMIT}"

# ------------------------------------------------------------------
# Install monorepo deps
# ------------------------------------------------------------------
echo ""
echo "==> Installing agents-js monorepo dependencies (pnpm install) ..."
(cd "${VENDOR_DIR}" && pnpm install)

# ------------------------------------------------------------------
# Build @livekit/agents (required as a build-time dep for the plugin)
# ------------------------------------------------------------------
echo ""
echo "==> Building @livekit/agents ..."
(cd "${VENDOR_DIR}" && pnpm --filter @livekit/agents build)

# ------------------------------------------------------------------
# Build the google plugin
#
# Note: the build runs `tsup` (JS) then `tsc --declaration` (types).
# `tsc` may fail on test files that reference packages not installed in
# this monorepo snapshot (e.g. @livekit/agents-plugins-test). We only
# need the JS output from tsup, so we check for dist/ existence after
# the command — a tsc failure in test files does not affect the runtime
# package.
# ------------------------------------------------------------------
echo ""
echo "==> Building @livekit/agents-plugin-google ..."
(cd "${VENDOR_DIR}" && pnpm --filter @livekit/agents-plugin-google build) || true

# ------------------------------------------------------------------
# Verify — tsup success is what matters; tsc errors in test files are OK
# ------------------------------------------------------------------
if [ ! -f "${PLUGIN_DIR}/dist/index.js" ]; then
  echo ""
  echo "ERROR: Build failed — ${PLUGIN_DIR}/dist/index.js does not exist." >&2
  echo "       Check the build output above for errors from tsup (not tsc)." >&2
  exit 1
fi

echo ""
echo "==> Done. Built plugin at: ${PLUGIN_DIR}"
echo ""
echo "Next step: run 'pnpm install' in the repo root to link the local package."
