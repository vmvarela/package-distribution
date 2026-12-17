#!/usr/bin/env bash
set -euo pipefail

fail() { printf '::error::%s\n' "$1" >&2; exit 1; }

channel="$1"
receiver="$2"
version="${REQUESTED_VERSION:-}"
case "${EVENT_ACTION:-}" in
  update-package)
    target="${EVENT_PACKAGE:-}"
    [[ -n "$version" ]] || fail "update-package requires a version"
    ;;
  update-*) target="${EVENT_ACTION#update-}" ;;
  '') target="${INPUT_PACKAGE:-}" ;;
  *) fail "Unknown package update event" ;;
esac
[[ "$target" =~ ^[a-z0-9][a-z0-9-]*$ ]] || fail "Invalid catalog project ID"

catalog="$(dirname "$0")/../catalog/$target.json"
[[ -f "$catalog" ]] || fail "Project is not in the pinned catalog: $target"
repo="$(jq -er --arg channel "$channel" --arg receiver "$receiver" --arg project "$target" '
  select(.project == $project and .channels[$channel].repo == $receiver) | .repo
' "$catalog")" || fail "Project $target is not configured for this receiver"

if [[ -z "$version" ]]; then version="$(gh api "repos/$repo/releases/latest" --jq .tag_name)"; fi
version="${version#v}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Expected a stable version for $target"

printf 'target=%s\ncatalog=%s\nversion=%s\n' "$target" "$catalog" "$version" >> "${GITHUB_OUTPUT:?}"
