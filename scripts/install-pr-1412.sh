#!/usr/bin/env bash
# install-pr-1412.sh — build @livekit/agents-plugin-google from PR #1412 source
#
# PR #1412 added toolBehavior: NON_BLOCKING + toolResponseScheduling: WHEN_IDLE
# to @livekit/agents-plugin-google. These features were merged one day after
# @livekit/agents-plugin-google@1.4.0 was published, so they are not yet on npm.
#
# This script clones the agents-js repo, checks out the PR #1412 merge commit,
# builds the google plugin, and places it at ./vendor/agents-js-1412/plugins/google
# so that package.json's file: reference resolves correctly.
#
# Idempotent: safe to re-run. If the vendor dir already exists with the correct
# commit checked out, nothing is done.
#
# Prerequisites: git, node (>=20), pnpm
#
# Usage:
#   bash scripts/install-pr-1412.sh
#   # then: pnpm install

set -euo pipefail

REPO_URL="https://github.com/livekit/agents-js"
TARGET_COMMIT="7ab3aee26fdc92c78c40a05f095939d84ffb5961"
VENDOR_DIR="./vendor/agents-js-1412"
PLUGIN_DIR="${VENDOR_DIR}/plugins/google"

# Resolve script dir so the script works regardless of CWD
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
# Clone
# ------------------------------------------------------------------
mkdir -p "${REPO_ROOT}/vendor"

echo "==> Cloning ${REPO_URL} ..."
git clone --no-checkout --depth=200 "${REPO_URL}" "${VENDOR_DIR}"

echo "==> Checking out commit ${TARGET_COMMIT} ..."
git -C "${VENDOR_DIR}" checkout "${TARGET_COMMIT}"

# ------------------------------------------------------------------
# Install monorepo deps
# ------------------------------------------------------------------
echo ""
echo "==> Installing agents-js monorepo dependencies (pnpm install) ..."
if ! command -v pnpm &>/dev/null; then
  echo "ERROR: pnpm not found. Install it with: npm install -g pnpm" >&2
  exit 1
fi
(cd "${VENDOR_DIR}" && pnpm install --frozen-lockfile 2>&1 || pnpm install)

# ------------------------------------------------------------------
# Build the google plugin
# ------------------------------------------------------------------
echo ""
echo "==> Building @livekit/agents-plugin-google ..."
(cd "${VENDOR_DIR}" && pnpm --filter @livekit/agents-plugin-google build)

# ------------------------------------------------------------------
# Verify
# ------------------------------------------------------------------
if [ ! -d "${PLUGIN_DIR}/dist" ]; then
  echo ""
  echo "ERROR: Build completed but ${PLUGIN_DIR}/dist does not exist." >&2
  echo "       Check the build output above for errors." >&2
  exit 1
fi

echo ""
echo "==> Done. Built plugin at: ${PLUGIN_DIR}"
echo ""
echo "Next step: run 'pnpm install' in the repo root to link the local package."
