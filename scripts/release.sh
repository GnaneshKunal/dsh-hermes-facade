#!/usr/bin/env bash
# Cut a release of ONE package: verify, test, pack-check, publish, tag, push.
#
#   npm login        # once, or export NODE_AUTH_TOKEN / write ~/.npmrc
#   bash scripts/release.sh hermes      # packages/hermes   -> tag hermes-v<version>
#   bash scripts/release.sh host        # packages/host     -> tag host-v<version>
#   bash scripts/release.sh opencode    # packages/opencode -> tag opencode-v<version>
#
# Release a host bump before the facades that depend on it.
#
# The tag push triggers .github/workflows/release.yml, which publishes nothing
# (this script already did) and creates the GitHub Release from
# packages/<dir>/docs/RELEASE-v<version>.md.
set -euo pipefail

DIR="${1:-}"
if [ -z "$DIR" ] || [ ! -f "$(dirname "$0")/../packages/$DIR/package.json" ]; then
  echo "usage: bash scripts/release.sh <hermes|host|opencode>" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PKG="$ROOT/packages/$DIR"
cd "$ROOT"
NAME=$(node -p "require('$PKG/package.json').name")
VERSION=$(node -p "require('$PKG/package.json').version")
TAG="$DIR-v$VERSION"
BRANCH=$(git rev-parse --abbrev-ref HEAD)

echo "releasing $NAME $VERSION from $BRANCH"

if [ "$BRANCH" != "main" ]; then
  echo "error: release from main, not $BRANCH" >&2
  exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
  echo "error: working tree is dirty; commit first" >&2
  exit 1
fi
if [ ! -f "$PKG/docs/RELEASE-v$VERSION.md" ]; then
  echo "warning: packages/$DIR/docs/RELEASE-v$VERSION.md is missing; the GitHub Release will use generated notes" >&2
fi

echo "--- check"
npm run check --workspace "packages/$DIR"
echo "--- test"
npm test --workspace "packages/$DIR"
echo "--- pack contents"
(cd "$PKG" && npm pack --dry-run 2>&1 | tail -25)

if npm view "$NAME@$VERSION" version >/dev/null 2>&1; then
  echo "npm already has $NAME@$VERSION; skipping publish"
else
  echo "--- publish"
  (cd "$PKG" && npm publish --access public)
fi

if git rev-parse "$TAG" >/dev/null 2>&1; then
  echo "tag $TAG already exists"
else
  git tag -a "$TAG" -m "$NAME $VERSION"
fi
git push origin "$TAG"
echo "released $TAG"
