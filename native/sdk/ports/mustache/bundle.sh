#!/bin/sh
# Publisher step only. Keep the upstream license inside the two-file release.
set -euC
dest=${1:?Pass a new absolute package directory}
case "$dest" in /*) ;; *) echo 'Expected an absolute path.' >&2; exit 2 ;; esac
cd "$(dirname "$0")"
printf '%s  %s\n' \
  d7fd0603512461e8edbd81686bead2ab82df3389b9cca235dd9d5b408848e02a vendor/mustache.min.js.in \
  e60b280838180a70cbb4b934f825c8119cdcf8912259ff4c6da20b284231c832 vendor/LICENSE |
  sha256sum --check --status
mkdir -m 700 "$dest"
cat plugin.json > "$dest/plugin.json"
{
  echo '/* Mustache.js 4.2.0'
  cat vendor/LICENSE
  echo '*/'
  echo 'const module = { exports: {} }, exports = module.exports;'
  cat vendor/mustache.min.js.in
  echo 'const Mustache = module.exports;'
  cat render.js
} > "$dest/index.js"
