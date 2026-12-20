#!/usr/bin/env bash
# Best-effort, shard-local evidence. Only the first observation of each phase
# wins, including unavailable probes. Never put arbitrary command output in
# the artifact or emit diagnostic output into a guide transcript.
set -u -o pipefail
phase=${1:-}
case "$phase" in
  before-provider-setup|after-provider-setup-before-guides|after-first-successful-start|first-composer-tls-failure) ;;
  *) exit 0 ;;
esac
report=${LANDO_CI_COMPOSER_REPORT:-}
probe=${LANDO_CI_COMPOSER_PROBE:-$(dirname -- "$0")/composer-tls-probe.sh}
real=${LANDO_CI_REAL_BINARY:-}
[[ ${CI:-} == true && -n "$report" ]] || exit 0

# Filter both sides identically. No free-form paths, URLs, error strings,
# certificate fields or environment values are admitted.
observe() {
  local scope=$1 deadline=$2 timestamp output= evidence= provenance= mapping=unavailable
  local complete=no LC_ALL=C
  shift 2
  namespace_tag=
  resolver=unavailable
  hostname_mismatch=no
  printf 'scope=%s\n' "$scope"
  # Use the same runner clock immediately before each scope, including exec.
  timestamp=$(date -u +%s 2>/dev/null) || timestamp=
  if [[ "$timestamp" =~ ^[0-9]{1,12}$ ]]; then
    printf 'observed-at-unix=%s\n' "$timestamp"
  fi
  if (( $# )); then
    local address='(([0-9]{1,3}\.){3}[0-9]{1,3}|[0-9a-fA-F:.]{0,22}:[0-9a-fA-F:.]{0,22})'
    # Keep trailing newlines in the byte count and retain a failed probe's TLS lines.
    if evidence=$(
      timeout -k 1 "$deadline" "$@" 2>/dev/null | head -c 4097
      status=$?
      printf .
      exit "$status"
    ) && (( ${#evidence} <= 4097 )); then
      complete=yes
    fi
    evidence=${evidence%.}
    output=$(printf '%s\n' "${evidence:0:4096}" |
      LC_ALL=C grep -aEx "(proxy-present=(yes|no)|curl-remote=$address?|openssl-connecting-to=$address|curl-verify=[0-9]{1,3}|curl-exit=[0-9]{1,3}|curl=unavailable|openssl-verify-error=[0-9]{1,3}|openssl-exit=[0-9]{1,3}|openssl=unavailable)" |
      head -12) || :
  fi
  printf '%s\n' "${output:-probe=unavailable}"
  if [[ "$phase" == first-composer-tls-failure ]]; then
    if [[ "$complete" == yes ]]; then
      provenance=$(printf '%s\n' "$evidence" | grep -a '^local-provenance=') || :
      if [[ "$provenance" =~ ^local-provenance=([a-f0-9]{64}),(loopback|other|absent)$ ]]; then
        namespace_tag=${BASH_REMATCH[1]}
        mapping=${BASH_REMATCH[2]}
      fi
      if grep -qx 'openssl-verify-error=62' <<< "$output"; then
        hostname_mismatch=yes
      fi
      provenance=$(printf '%s\n' "$evidence" | grep -a '^local-resolver=') || :
      if [[ "$provenance" =~ ^local-resolver=(loopback|non-loopback|mixed|unavailable)$ ]]; then
        resolver=${BASH_REMATCH[1]}
      fi
    fi
    printf 'hosts-mapping=%s\n' "$mapping"
  fi
}

{
  # Open before claiming, so an unusable report cannot affect a command.
  mkdir -- "$report.$phase" || exit 0
  printf 'phase=%s endpoint=api.github.com:443\n' "$phase"
  observe runner-host 11 bash "$probe" "$phase"
  host_namespace=$namespace_tag
  host_resolver=$resolver
  case "$phase" in
    after-first-successful-start|first-composer-tls-failure)
      if [[ -r "$probe" && -x "$real" ]]; then
        observe appserver 15 "$real" exec appserver -- bash -c "$(< "$probe")" composer-tls-probe "$phase"
      else
        observe appserver 15
      fi
      ;;
  esac
  if [[ "$phase" == first-composer-tls-failure ]]; then
    relation=unavailable
    if [[ -n "$host_namespace" && -n "$namespace_tag" ]]; then
      relation=different
      [[ "$host_namespace" == "$namespace_tag" ]] && relation=same
    fi
    printf 'network-namespace=%s\n' "$relation"
    if [[ "$hostname_mismatch" == yes ]]; then
      printf 'runner-host-resolver-config=%s\nappserver-resolver-config=%s\n' "$host_resolver" "$resolver"
    fi
  fi
} 2>/dev/null >>"$report" || :
exit 0
