#!/usr/bin/env bash
# Host or appserver, same credential-free HTTPS endpoint. An explicit proxy
# makes this comparison inconclusive; do not send traffic or override routing.
set -u -o pipefail
unset SSLKEYLOGFILE
classify_hosts() {
  # "loopback" means at least one matching entry, not the resolver's choice.
  LC_ALL=C awk '
    function loopback(ip, fields, count, i) {
      count = split(ip, fields, ".")
      if (count == 4 && fields[1] == "127") {
        for (i = 2; i <= 4; i++)
          if (fields[i] !~ /^[0-9]+$/ || fields[i] > 255) return 0
        return 1
      }
      if (ip !~ /^[0:]+1$/ || ip ~ /:::/ || ip ~ /::.*::/ || ip ~ /^:[^:]/) return 0
      count = split(ip, fields, ":")
      if (count > 8 || (ip !~ /::/ && count != 8)) return 0
      for (i = 1; i <= count; i++)
        if (length(fields[i]) > 4) return 0
      return 1
    }
    {
      sub(/#.*/, "")
      for (i = 2; i <= NF; i++)
        if (tolower($i) == "api.github.com") {
          found = 1
          if (loopback($1)) loop = 1
          next
        }
    }
    END { print loop ? "loopback" : found ? "other" : "absent" }
  ' /etc/hosts 2>/dev/null
}

# Configured nameserver categories do not identify the responder, route, or TLS peer.
classify_resolver() {
  LC_ALL=C awk '
    function address(ip, groups, n, i, compressed) {
      if (ip !~ /:/) {
        n = split(ip, groups, ".")
        if (n != 4) return ""
        for (i = 1; i <= n; i++)
          if (groups[i] !~ /^(0|[1-9][0-9]?[0-9]?)$/ || groups[i] > 255) return ""
        return groups[1] == "127" ? "loopback" : "non-loopback"
      }
      if (ip !~ /^[0-9a-fA-F:]+$/ || ip ~ /:::/ || ip ~ /::.*::/ ||
          ip ~ /^:[^:]/ || ip ~ /[^:]:$/) return ""
      compressed = ip ~ /::/
      n = split(ip, groups, ":")
      for (i = 1; i <= n; i++)
        if (length(groups[i]) > 4) return ""
      # Empty fields at the ends are artifacts of splitting a compressed address.
      if (compressed) n -= (groups[1] == "") + (groups[n] == "")
      if ((!compressed && n != 8) || (compressed && n > 8)) return ""
      return ip ~ /^[0:]+1$/ ? "loopback" : "non-loopback"
    }
    NR > 256 || length($0) > 4096 { invalid = 1; exit }
    {
      sub(/[#;].*/, "")
      if ($1 != "nameserver") next
      kind = address($2)
      if (NF != 2 || kind == "") { invalid = 1; exit }
      seen[kind] = 1
    }
    END {
      if (invalid || (!seen["loopback"] && !seen["non-loopback"])) print "unavailable"
      else if (seen["loopback"] && seen["non-loopback"]) print "mixed"
      else print seen["loopback"] ? "loopback" : "non-loopback"
    }
  ' /etc/resolv.conf 2>/dev/null
}

if [[ ${1:-} == first-composer-tls-failure ]]; then
  if resolver=$(classify_resolver); then
    printf 'local-resolver=%s\n' "$resolver"
  fi
  # Emit one complete observation. The collector keeps the tag out of the report.
  if tag=$(stat -Lc '%d:%i' /proc/self/ns/net 2>/dev/null | sha256sum 2>/dev/null) &&
    mapping=$(classify_hosts); then
    printf 'local-provenance=%s,%s\n' "${tag%% *}" "$mapping"
  fi
fi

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
