#!/usr/bin/env bash
# Observe the first successful start of an affected guide (not a router
# publication event) and the first matching Composer error.
set -eu
real=${LANDO_CI_REAL_BINARY:?}
probe=${LANDO_CI_COMPOSER_PROBE:-}
report=${LANDO_CI_COMPOSER_REPORT:-}
if [[ ${CI:-} != true || ${1:-} != start || -z "$report" ]]; then
  exec "$real" "$@"
fi
# Scenario contexts use mkdtemp("lando-scenario-<guide>-<scenario>-").
case "/$PWD/" in
  */lando-scenario-drupal-cms-reader-path-??????/*|\
  */lando-scenario-drupal-reader-path-??????/*|\
  */lando-scenario-drupal-production-copy-copy-and-sanitize-??????/*) ;;
  *) exec "$real" "$@" ;;
esac
observer=$(dirname -- "$0" 2>/dev/null)/composer-tls-observe.sh || exec "$real" "$@"
[[ -r "$probe" && -r "$observer" ]] || exec "$real" "$@"
# Once both launcher-owned phases have been claimed, do not buffer more starts.
if [[ -d "$report.after-first-successful-start" && -d "$report.first-composer-tls-failure" ]]; then
  exec "$real" "$@"
fi
for utility in mktemp cat grep rm rmdir bash; do
  command -v "$utility" >/dev/null || exec "$real" "$@"
done
tmp=$(mktemp -d 2>/dev/null) || exec "$real" "$@"
trap 'rm -f -- "$tmp/stdout" "$tmp/stderr" 2>/dev/null || :; rmdir -- "$tmp" 2>/dev/null || :' EXIT
rc=0
"$real" "$@" >"$tmp/stdout" 2>"$tmp/stderr" || rc=$?
cat "$tmp/stdout" || :
cat "$tmp/stderr" >&2 || :
if (( rc == 0 )); then
  bash "$observer" after-first-successful-start >/dev/null 2>&1 || :
elif grep -Eq 'curl error 60 while downloading https://api\.github\.com/repos/' "$tmp/stdout" "$tmp/stderr"; then
  bash "$observer" first-composer-tls-failure >/dev/null 2>&1 || :
fi
exit "$rc"
