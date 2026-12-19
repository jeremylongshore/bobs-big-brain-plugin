#!/usr/bin/env bash
# Packed-installer smoke: build the exact npm tarball, install it into a scratch
# prefix with a scratch HOME, and run the installer's --help. 1.2.0 shipped a
# bin/init.mjs that did not parse (an unescaped apostrophe after the rename), so
# `npx governed-second-brain init` failed for every new user and nothing caught it:
# CI ran the source tree, never the package. This runs what npm users run.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Every JavaScript file the package ships must parse.
cd "$root"
tarball="$(npm pack --silent --pack-destination "$work" | tail -1)"
mkdir -p "$work/unpacked"
tar -xzf "$work/$tarball" -C "$work/unpacked"
checked=0
while IFS= read -r -d '' f; do
  node --check "$f"
  checked=$((checked + 1))
done < <(find "$work/unpacked/package" \( -name '*.mjs' -o -name '*.cjs' -o -name '*.js' \) -not -path '*/node_modules/*' -print0)
echo "packed-installer: $checked shipped JavaScript files parse"

# Install the tarball the way npm users get it, then run the installer.
mkdir -p "$work/home" "$work/prefix"
HOME="$work/home" npm_config_cache="$work/home/.npm" \
  npm install --prefix "$work/prefix" --no-audit --no-fund --ignore-scripts "$work/$tarball" >/dev/null
bin="$work/prefix/node_modules/.bin/governed-second-brain"
out="$(HOME="$work/home" "$bin" init --help 2>&1)" || { printf '%s\n' "$out" >&2; echo "packed-installer: init --help failed" >&2; exit 1; }
case "$out" in
  *"Usage: governed-second-brain init"*) echo "packed-installer: PASS (installed tarball runs init --help)" ;;
  *) printf '%s\n' "$out" >&2; echo "packed-installer: unexpected --help output" >&2; exit 1 ;;
esac
