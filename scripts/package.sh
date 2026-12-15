#!/bin/sh
# Builds <id>-<version>.turtle-ext (a ZIP of the committed files, minus the
# export-ignore paths in .gitattributes) from a commit (default: HEAD).
#   scripts/package.sh [ref] [out-dir]
set -eu
cd "$(dirname "$0")/.."
ref=${1:-HEAD}
out=${2:-.}
manifest=$(git show "$ref:manifest.json")
id=$(printf '%s' "$manifest" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
version=$(printf '%s' "$manifest" | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')
file="$out/$id-$version.turtle-ext"
git archive --format=zip -o "$file" "$ref"
echo "$file"
