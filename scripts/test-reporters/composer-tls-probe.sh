#!/usr/bin/env bash
# Run inside the failed appserver. Never send credentials or relax TLS verification.
set -u -o pipefail
host=$1
port=$2
case $host:$port in
  *[!A-Za-z0-9.:-]*) exit 2 ;;
esac
printf 'proxy-present=%s\n' "$([[ -n ${HTTPS_PROXY:-}${https_proxy:-}${ALL_PROXY:-}${all_proxy:-} ]] && echo yes || echo no)"
php 2>/dev/null <<'PHP' || :
<?php
$locations = openssl_get_cert_locations();
printf("php-default-ca-file=%s\n", $locations["default_cert_file"]);
printf("php-curl-ca-configured=%s\n", ini_get("curl.cainfo") ? "yes" : "no");
PHP
rc=0
curl -q --head --silent --show-error --no-location --proto '=https' --connect-timeout 3 --max-time 7 \
  --output /dev/null --write-out 'curl-remote=%{remote_ip}\ncurl-verify=%{ssl_verify_result}\n' \
  "https://$host:$port/" || rc=$?
printf 'curl-exit=%s\n' "$rc"
if [[ -z "${HTTPS_PROXY:-}${https_proxy:-}${ALL_PROXY:-}${all_proxy:-}" ]]; then
  timeout 6 openssl s_client -connect "$host:$port" -servername "$host" -verify_hostname "$host" \
    -verify_return_error -brief </dev/null 2>&1 | grep -E '^(Peer certificate:|Verification:|Verification error:|depth=0 |verify error:)' | head -8 || :
else
  echo 'direct-tls-probe=skipped-proxy'
fi
exit "$rc"
