#!/usr/bin/env bash
# Host or appserver, same credential-free HTTPS endpoint. An explicit proxy
# makes this comparison inconclusive; do not send traffic or override routing.
set -u -o pipefail
unset SSLKEYLOGFILE
if [[ -n ${HTTPS_PROXY:-}${https_proxy:-}${HTTP_PROXY:-}${http_proxy:-}${ALL_PROXY:-}${all_proxy:-} ]]; then
  echo 'proxy-present=yes'
  exit 0
fi
echo 'proxy-present=no'
if command -v curl >/dev/null; then
  rc=0
  curl -q --head --silent --no-location --proto '=https' --connect-timeout 3 --max-time 5 \
    --output /dev/null --write-out 'curl-remote=%{remote_ip}\ncurl-verify=%{ssl_verify_result}\n' \
    'https://api.github.com:443/' 2>/dev/null || rc=$?
  printf 'curl-exit=%s\n' "$rc"
else
  echo 'curl=unavailable'
fi
# Never report the subject, issuer, PEM or OpenSSL's free-form error text.
# Curl can leave remote_ip empty when the handshake fails. On OpenSSL versions
# that print "Connecting to", keep the attempted address (not a claimed
# verified peer); numeric error 62 identifies hostname mismatch.
if command -v timeout >/dev/null && command -v openssl >/dev/null; then
  rc=0
  timeout -k 1 4 openssl s_client -connect api.github.com:443 -servername api.github.com \
    -verify_hostname api.github.com -verify_return_error -brief </dev/null 2>&1 |
    LC_ALL=C sed -nE \
      -e 's/^Connecting to ([0-9a-fA-F:.]{1,45})$/openssl-connecting-to=\1/p' \
      -e 's/^verify error:num=([0-9]{1,3}):.*$/openssl-verify-error=\1/p' |
    head -6 || rc=$?
  printf 'openssl-exit=%s\n' "$rc"
else
  echo 'openssl=unavailable'
fi
