#!/bin/sh
# Publisher step only. Keep the upstream license inside the two-file release.
set -eu
cd "$(dirname "$0")"
lib=../../../../node_modules/mustache
printf '%s  %s\n' \
  d7fd0603512461e8edbd81686bead2ab82df3389b9cca235dd9d5b408848e02a "$lib/mustache.min.js" \
  e60b280838180a70cbb4b934f825c8119cdcf8912259ff4c6da20b284231c832 "$lib/LICENSE" |
  sha256sum --check --status
{
  echo '/* Mustache.js 4.2.0'
  cat "$lib/LICENSE"
  echo '*/'
  echo 'const module = { exports: {} }, exports = module.exports;'
  cat "$lib/mustache.min.js"
  echo 'const Mustache = module.exports;'
  cat render.js
}
