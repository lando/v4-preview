#!/usr/bin/env bash
# Standalone fixture runner, also invoked by Bun. All TLS commands are fakes.
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
export CI=true LANDO_CI_COMPOSER_PROBE="$here/composer-tls-probe.sh"
export LANDO_CI_REAL_BINARY="$root/lando" LANDO_CI_COMPOSER_REPORT="$root/report"
export FIXTURE_LOG="$root/calls" FIXTURE_CLOCK="$root/clock" FIXTURE_STDOUT="$root/stdout"
export FIXTURE_HOSTS_ROOT="$root" FIXTURE_AWK="$(command -v awk)"
export FIXTURE_TLS_MODE=success FIXTURE_SCOPE=host SSLKEYLOGFILE="$root/keylog"
unset HTTPS_PROXY https_proxy HTTP_PROXY http_proxy ALL_PROXY all_proxy
mkdir "$root/bin" "$root/minimal"
for utility in bash cat cmp dirname grep head ln mkdir mktemp rm rmdir sed; do
  for bin in bin minimal; do ln -s "$(command -v "$utility")" "$root/$bin/$utility"; done
done
timeout_path=$(command -v timeout)
ln -s "$timeout_path" "$root/bin/timeout"
cat > "$root/bin/date" <<'SH'
#!/bin/bash
read -r n < "$FIXTURE_CLOCK" || exit 1
printf '%s\n' "$((n + 1))" > "$FIXTURE_CLOCK"
printf '%s\n' "$n"
SH
cat > "$root/bin/curl" <<'SH'
#!/bin/bash
set -eu
[[ ! -v SSLKEYLOGFILE ]]
[[ "$*" == "-q --head --silent --no-location --proto =https --connect-timeout 3 --max-time 5 --output /dev/null --write-out curl-remote=%{remote_ip}\ncurl-verify=%{ssl_verify_result}\n https://api.github.com:443/" ]]
printf 'curl %s %s\n' "$FIXTURE_SCOPE" "$FIXTURE_TLS_MODE" >> "$FIXTURE_LOG"
printf 'raw auth: fake-sensitive-token\n' >&2
if [[ "$FIXTURE_TLS_MODE" == success ]]; then
  printf 'curl-remote=192.0.2.1\ncurl-verify=0\n'
else
  printf 'curl-remote=\ncurl-verify=1\n'
  exit 60
fi
SH
cat > "$root/bin/openssl" <<'SH'
#!/bin/bash
set -eu
[[ ! -v SSLKEYLOGFILE ]]
[[ "$*" == "s_client -connect api.github.com:443 -servername api.github.com -verify_hostname api.github.com -verify_return_error -brief" ]]
printf 'openssl %s %s\n' "$FIXTURE_SCOPE" "$FIXTURE_TLS_MODE" >> "$FIXTURE_LOG"
printf 'Peer certificate: fake-sensitive-token\n-----BEGIN CERTIFICATE-----\n' >&2
if [[ "$FIXTURE_TLS_MODE" == mismatch ]]; then
  printf 'Connecting to 127.0.0.2\nverify error:num=62:hostname mismatch fake-sensitive-token\n' >&2
  exit 1
elif [[ "$FIXTURE_TLS_MODE" == issuer ]]; then
  printf 'Connecting to 127.0.0.2\nverify error:num=20:unable to get local issuer certificate fake-sensitive-token\n' >&2
  exit 1
fi
printf 'Connecting to 192.0.2.1\n' >&2
SH
ln -s "$(command -v sha256sum)" "$root/bin/sha256sum"
cat > "$root/bin/stat" <<'SH'
#!/bin/bash
set -eu
[[ "$*" == '-Lc %d:%i /proc/self/ns/net' ]]
printf 'provenance %s\n' "$FIXTURE_SCOPE" >> "$FIXTURE_HOSTS_ROOT/provenance-calls"
if [[ "$FIXTURE_SCOPE" == host || ${FIXTURE_NAMESPACE_SAME:-} == yes ]]; then
  printf '1:987654321\n'
else
  printf '1:123456789\n'
fi
SH
cat > "$root/bin/awk" <<'SH'
#!/bin/bash
set -eu
[[ $# == 2 ]]
case "$2" in
  /etc/hosts) file=hosts ;;
  /etc/resolv.conf)
    file=resolver
    printf 'resolver %s\n' "$FIXTURE_SCOPE" >> "$FIXTURE_HOSTS_ROOT/resolver-calls"
    ;;
  *) exit 1 ;;
esac
exec "$FIXTURE_AWK" "$1" "$FIXTURE_HOSTS_ROOT/$file-$FIXTURE_SCOPE"
SH
: > "$root/hosts-host"
: > "$root/hosts-appserver"
printf 'nameserver 127.0.0.53 # local\nnameserver 0:0:0:0:0:0:0:0001\n' > "$root/resolver-host"
printf '# nameserver 127.0.0.1\nnameserver 2001:db8::53\nnameserver 192.0.2.53 ; inert\nsearch fake-sensitive-token\n' > "$root/resolver-appserver"
cat > "$root/lando" <<'SH'
#!/bin/bash
set -eu
case "$1" in
  exec)
    [[ "$2 $3 $4 $5" == 'appserver -- bash -c' ]]
    printf 'raw auth: fake-sensitive-token\n'
    [[ ${FIXTURE_APP_UNAVAILABLE:-} != yes ]] || exit 127
    shift 3
    end=${FIXTURE_APP_END:-complete}
    if [[ "$end" == complete || "$end" == missing-hosts ]]; then FIXTURE_SCOPE=appserver exec "$@"; fi
    FIXTURE_SCOPE=appserver "$@"
    case "$end" in
      failed) exit 1 ;;
      timed-out) exit 124 ;;
      truncated) printf '%5000s' x ;;
    esac
    ;;
  *)
    # An unrelated command must inherit the caller's stdout, not a temp file.
    if [[ ${FIXTURE_PASSTHROUGH:-} == yes ]]; then
      [[ /proc/self/fd/1 -ef "$FIXTURE_STDOUT" ]]
    fi
    printf 'start output\n'; printf '%s\n' "$FIXTURE_ERROR" >&2; exit "$FIXTURE_STATUS"
    ;;
esac
SH
chmod +x "$root/bin/"{date,curl,openssl,stat,awk} "$root/lando"
ln -s "$root/bin/date" "$root/minimal/date"
export PATH="$root/bin"
printf '1234567890\n' > "$FIXTURE_CLOCK"
for scenario in drupal-cms-reader-path drupal-reader-path drupal-production-copy-copy-and-sanitize drupal-production-copy-other drupal-production-copy-copy-and-sanitize-extra; do
  mkdir "$root/lando-scenario-$scenario-abc123"
done

run() {
  local status=$1 error=$2 rc=0
  FIXTURE_STATUS=$status FIXTURE_ERROR=$error "$here/composer-tls-launcher.sh" "${3:-start}" >"$root/stdout" 2>"$root/stderr" || rc=$?
  [[ $rc == "$status" ]]
  printf 'start output\n' | cmp - "$root/stdout"
  printf '%s\n' "$error" | cmp - "$root/stderr"
}
signature='curl error 60 while downloading https://api.github.com/repos/example/repo/zipball/fixture'
for scenario in drupal-production-copy-other drupal-production-copy-copy-and-sanitize-extra; do
  cd "$root/lando-scenario-$scenario-abc123"
  FIXTURE_PASSTHROUGH=yes run 17 "$signature"
  FIXTURE_PASSTHROUGH=yes run 0 ''
done
cd "$root/lando-scenario-drupal-production-copy-copy-and-sanitize-abc123"
FIXTURE_PASSTHROUGH=yes run 1 "$signature" stop
CI=false FIXTURE_PASSTHROUGH=yes run 17 "$signature"
run 1 'different failure'
run 1 'curl error 60 while downloading https://other.example/repos/fixture'
[[ ! -e "$LANDO_CI_COMPOSER_REPORT" ]]

# Compare the complete report, including independently advancing scope times.
phase() { printf 'phase=%s endpoint=api.github.com:443\n' "$1"; }
scope() {
  printf 'scope=%s\nobserved-at-unix=%s\n' "$1" "$2"
  case "$3" in
    success) printf 'proxy-present=no\ncurl-remote=192.0.2.1\ncurl-verify=0\ncurl-exit=0\nopenssl-connecting-to=192.0.2.1\nopenssl-exit=0\n';;
    mismatch|issuer)
      local verify=62
      if [[ "$3" == issuer ]]; then verify=20; fi
      printf 'proxy-present=no\ncurl-remote=\ncurl-verify=1\ncurl-exit=60\nopenssl-connecting-to=127.0.0.2\nopenssl-verify-error=%s\nopenssl-exit=1\n' "$verify";;
    proxy) printf 'proxy-present=yes\n';;
    unavailable) printf 'probe=unavailable\n';;
    no-tools) printf 'proxy-present=no\ncurl=unavailable\nopenssl=unavailable\n';;
  esac
  if [[ $# -ge 4 ]]; then printf 'hosts-mapping=%s\n' "$4"; fi
}
relation() { printf 'network-namespace=%s\n' "$1"; }
check_report() { cmp "$LANDO_CI_COMPOSER_REPORT" "$root/expected"; }
observe() { bash "$here/composer-tls-observe.sh" "$1"; }
for name in before-provider-setup after-provider-setup-before-guides; do
  observe "$name"
  observe "$name"
done
run 0 "$signature"
run 0 ''
[[ ! -e "$root/provenance-calls" && ! -e "$root/resolver-calls" ]]
printf '192.0.2.9 api.github.com.invalid # api.github.com\n127.0.0.2 alias API.GITHUB.COM\n' > "$root/hosts-host"
printf '192.0.2.10 api.github.com\n' > "$root/hosts-appserver"
export FIXTURE_TLS_MODE=mismatch
run 17 "$signature"
FIXTURE_PASSTHROUGH=yes run 34 "$signature"
{
  phase before-provider-setup; scope runner-host 1234567890 success
  phase after-provider-setup-before-guides; scope runner-host 1234567891 success
  phase after-first-successful-start; scope runner-host 1234567892 success; scope appserver 1234567893 success
  phase first-composer-tls-failure; scope runner-host 1234567894 mismatch loopback; scope appserver 1234567895 mismatch other; relation different
  printf 'runner-host-resolver-config=loopback\nappserver-resolver-config=non-loopback\n'
} > "$root/expected"
check_report
[[ "$(cat "$root/resolver-calls")" == $'resolver host\nresolver appserver' ]]
printf 'nameserver ::1\nnameserver 192.0.2.53\n' > "$root/resolver-host"
printf 'nameserver 127.0.0.999\nnameserver ::1\n' > "$root/resolver-appserver"
[[ "$(cat "$root/provenance-calls")" == $'provenance host\nprovenance appserver' ]]
printf '2001:db8::1 api.github.com.invalid # api.github.com\n' > "$root/hosts-host"
printf '192.0.2.10 api.github.com\n0:0:0:0:0:0:0:0001 alias api.github.com # inert\n' > "$root/hosts-appserver"
[[ "$(cat "$FIXTURE_LOG")" == $'curl host success\nopenssl host success\ncurl host success\nopenssl host success\ncurl host success\nopenssl host success\ncurl appserver success\nopenssl appserver success\ncurl host mismatch\nopenssl host mismatch\ncurl appserver mismatch\nopenssl appserver mismatch' ]]

# Reuse the reader paths for proxy and issuer controls.
calls=$(cat "$FIXTURE_LOG")
cd "$root/lando-scenario-drupal-cms-reader-path-abc123"
export LANDO_CI_COMPOSER_REPORT="$root/proxy"
printf '1234567890\n' > "$FIXTURE_CLOCK"
FIXTURE_NAMESPACE_SAME=yes HTTPS_PROXY='https://user:fake-sensitive-token@example.invalid' run 17 "$signature"
{ phase first-composer-tls-failure; scope runner-host 1234567890 proxy absent; scope appserver 1234567891 proxy loopback; relation same; } > "$root/expected"
check_report
[[ "$(cat "$FIXTURE_LOG")" == "$calls" && ! -e "$SSLKEYLOGFILE" ]]

printf '::1 api.github.com\n' > "$root/hosts-appserver"
cd "$root/lando-scenario-drupal-reader-path-abc123"
export LANDO_CI_COMPOSER_REPORT="$root/issuer"
printf '1234567890\n' > "$FIXTURE_CLOCK"
FIXTURE_TLS_MODE=issuer run 17 "$signature"
{ phase first-composer-tls-failure; scope runner-host 1234567890 issuer absent; scope appserver 1234567891 issuer loopback; relation different; } > "$root/expected"
check_report
run 17 "$signature"
check_report

# The production parser runs in the probe. An inert proxy marker returns
# before either fake TLS command, avoiding a launcher per parser case.
check_resolver() {
  local expected=$1
  printf 'local-resolver=%s\n' "$expected" > "$root/expected"
  HTTPS_PROXY=fixture bash "$LANDO_CI_COMPOSER_PROBE" first-composer-tls-failure |
    grep '^local-resolver=' | cmp - "$root/expected"
}
calls=$(cat "$FIXTURE_LOG")
check_resolver mixed
FIXTURE_SCOPE=appserver check_resolver unavailable
printf 'nameserver 2001::db8::53\n' > "$root/resolver-host"
check_resolver unavailable
printf 'search fake-sensitive-token\n' > "$root/resolver-host"
check_resolver unavailable
rm "$root/resolver-host"
HTTPS_PROXY=fixture bash "$LANDO_CI_COMPOSER_PROBE" first-composer-tls-failure > "$root/probe-output"
if grep -q '^local-resolver=' "$root/probe-output"; then exit 1; fi
[[ "$(cat "$FIXTURE_LOG")" == "$calls" ]]

# Missing timeout, missing TLS tools, or missing appserver do not affect start.
export PATH="$root/minimal" LANDO_CI_COMPOSER_REPORT="$root/no-timeout"
printf '1234567890\n' > "$FIXTURE_CLOCK"
run 17 "$signature"
{ phase first-composer-tls-failure; scope runner-host 1234567890 unavailable unavailable; scope appserver 1234567891 unavailable unavailable; relation unavailable; } > "$root/expected"
check_report
ln -s "$timeout_path" "$root/minimal/timeout"
export LANDO_CI_COMPOSER_REPORT="$root/no-tls-tools"
run 17 "$signature"
{ phase first-composer-tls-failure; scope runner-host 1234567892 no-tools unavailable; scope appserver 1234567893 no-tools unavailable; relation unavailable; } > "$root/expected"
check_report
export PATH="$root/bin" LANDO_CI_COMPOSER_REPORT="$root/no-appserver"
FIXTURE_APP_UNAVAILABLE=yes run 17 "$signature"
{ phase first-composer-tls-failure; scope runner-host 1234567894 mismatch absent; scope appserver 1234567895 unavailable unavailable; relation unavailable; } > "$root/expected"
check_report

# A valid-looking observation followed by failure, timeout, or truncation
# still leaves provenance unavailable. The prior TLS lines survive.
{
  phase first-composer-tls-failure
  scope runner-host 1234567890 mismatch absent
  scope appserver 1234567891 mismatch unavailable
  relation unavailable
} > "$root/expected"
# A valid category emitted by an incomplete probe is still discarded.
printf 'nameserver ::1\n' > "$root/resolver-appserver"
for end in failed timed-out truncated missing-hosts; do
  if [[ "$end" == missing-hosts ]]; then
    rm "$root/hosts-appserver" "$root/resolver-appserver"
    printf 'runner-host-resolver-config=unavailable\nappserver-resolver-config=unavailable\n' >> "$root/expected"
  fi
  export LANDO_CI_COMPOSER_REPORT="$root/$end"
  printf '1234567890\n' > "$FIXTURE_CLOCK"
  FIXTURE_APP_END=$end run 17 "$signature"
  check_report
done

calls=$(cat "$FIXTURE_LOG")
export LANDO_CI_COMPOSER_REPORT="$root/missing-parent/report"
run 17 "$signature"
run 0 ''
LANDO_CI_COMPOSER_REPORT="$root/bin" run 17 "$signature"
LANDO_CI_COMPOSER_REPORT='' FIXTURE_PASSTHROUGH=yes run 17 "$signature"
LANDO_CI_COMPOSER_PROBE="$root/absent-probe" FIXTURE_PASSTHROUGH=yes run 17 "$signature"
[[ ! -e "$LANDO_CI_COMPOSER_REPORT" ]]
[[ "$(cat "$FIXTURE_LOG")" == "$calls" ]]
