#!/usr/bin/env bash
# Build the committed server in a new directory. Never touch the running service.
set -euo pipefail
umask 077
cd "$(git rev-parse --show-toplevel)"
sha=$(git rev-parse --verify HEAD)
releases=${1:-"$HOME/.local/share/pruze/releases"}
mkdir -p "$releases"
stage=$(mktemp -d "$releases/.stage.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
git archive "$sha" src package.json package-lock.json tsconfig.json index.html styles.css LICENSE THIRD_PARTY_NOTICES.md |
  tar -x -C "$stage"
(
  cd "$stage"
  npm ci --include=dev --no-audit --no-fund
  npm run build
  node -e 'require("node:fs").writeFileSync("build-meta.json", JSON.stringify({commit:process.argv[1],builtAt:new Date().toISOString()}))' "$sha"
)
mv -Tn -- "$stage" "$releases/$sha"
if [[ -d "$stage" ]]; then
  echo "Release already exists. Inspect it before reuse." >&2
  exit 1
fi
printf 'Staged %s\n' "$sha"
