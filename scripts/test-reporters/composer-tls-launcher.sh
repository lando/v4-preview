#!/usr/bin/env bash
# Keep the guide transcript and exit unchanged; report only the failed appserver probe.
set -eu
real=${LANDO_CI_REAL_BINARY:?}
probe=${LANDO_CI_COMPOSER_PROBE:-}
report=${LANDO_CI_COMPOSER_REPORT:-}
if [[ ${CI:-} != true || ${1:-} != start || ! -r "$probe" || -z "$report" ]]; then
  exec "$real" "$@"
fi
case "/$PWD/" in
  */lando-scenario-drupal-cms-reader-path-*/*|*/lando-scenario-drupal-reader-path-*/*) ;;
  *) exec "$real" "$@" ;;
esac
tmp=$(mktemp -d) || exec "$real" "$@"
trap 'rm -f -- "$tmp/stdout" "$tmp/stderr"; rmdir -- "$tmp"' EXIT
rc=0
"$real" "$@" >"$tmp/stdout" 2>"$tmp/stderr" || rc=$?
cat "$tmp/stdout"
cat "$tmp/stderr" >&2
if (( rc != 0 )) && grep -Eq 'curl error 60 while downloading https://api\.github\.com/repos/' "$tmp/stdout" "$tmp/stderr"; then
  {
    printf 'Composer TLS follow-up from the failed guide appserver\n'
    timeout -k 2 18 "$real" exec appserver -- bash -c "$(< "$probe")" -- api.github.com 443 2>/dev/null |
      LC_ALL=C tr -cd '\11\12\40-\176' |
      head -c 4096 |
      grep -E '^(proxy-present=(yes|no)|php-default-ca-file=/[[:alnum:]./_-]+|php-curl-ca-configured=(yes|no)|curl-remote=[[:xdigit:].:]*|curl-verify=[0-9]+|curl-exit=[0-9]+|direct-tls-probe=skipped-proxy|Peer certificate: [[:print:]]{0,220}|Verification: OK|Verification error: [[:print:]]{0,120}|depth=0 [[:print:]]{0,220}|verify error:num=[0-9]+:[[:print:]]{0,120})$' |
      head -16
  } >> "$report" || :
fi
exit "$rc"
