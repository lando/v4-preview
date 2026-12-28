#!/bin/sh
# Release template. Everything that acts on the host waits for the final line.
lando_install() (
  set -eu
  [ "${1:-}" = complete ] || exit 1

  fail() { printf 'Lando installer: %s\n' "$1" >&2; exit 1; }

  version='@@LANDO_VERSION@@'
  case "$version" in
    @@*) fail "This is a template. Use install.sh from the Lando release assets." ;;
  esac
  base_url=${LANDO_INSTALL_BASE_URL:-'@@LANDO_BASE_URL@@'}

  os=$(uname -s)
  arch=$(uname -m)
  if [ "$os:$arch" = Darwin:x86_64 ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; then
    arch=arm64
  fi
  case "$os:$arch" in
    Linux:x86_64|Linux:amd64) platform=linux-x64; digest='@@LANDO_SHA_LINUX_X64@@' ;;
    Linux:aarch64|Linux:arm64) platform=linux-arm64; digest='@@LANDO_SHA_LINUX_ARM64@@' ;;
    Darwin:x86_64) platform=darwin-x64; digest='@@LANDO_SHA_DARWIN_X64@@' ;;
    Darwin:arm64) platform=darwin-arm64; digest='@@LANDO_SHA_DARWIN_ARM64@@' ;;
    *) fail "Unsupported platform. Use macOS or glibc Linux on x64 or arm64, or use install.ps1 on Windows." ;;
  esac
  case "$platform" in
    linux-*)
      case "$(ldd --version 2>&1 || :)" in
        *musl*) fail "This Linux release requires glibc. Use a glibc-based Linux distribution." ;;
      esac ;;
  esac

  if command -v sha256sum >/dev/null 2>&1; then
    hash() { sha256sum; }
  elif command -v shasum >/dev/null 2>&1; then
    hash() { shasum -a 256; }
  else
    fail "Install sha256sum or shasum, then rerun this installer."
  fi

  tmp=$(mktemp -d "${TMPDIR:-/tmp}/lando-install.XXXXXXXX") ||
    fail "Cannot create a temporary directory. Set TMPDIR to a writable, executable directory."
  trap 'rm -rf -- "$tmp"' 0
  trap 'exit 1' HUP INT TERM
  binary=$tmp/lando
  url=${base_url%/}/lando-$platform

  download() {
    case "$url" in
      file://*) if [ -f "${url#file://}" ]; then cat "${url#file://}" > "$binary"; return; fi ;;
      https://*|http://*) ;;
      *) fail "Use an HTTPS, HTTP, or file:// artifact directory for LANDO_INSTALL_BASE_URL." ;;
    esac

    if command -v curl >/dev/null 2>&1; then
      set -- --silent
      if [ "${LANDO_INSTALL_NONINTERACTIVE:-}" != 1 ] && [ -t 2 ]; then set -- --progress-bar; fi
      curl --fail --location --globoff "$@" --output "$binary" -- "$url"
    elif command -v wget >/dev/null 2>&1; then
      set --
      if [ "${LANDO_INSTALL_NONINTERACTIVE:-}" = 1 ] || [ ! -t 2 ]; then set -- -q; fi
      wget "$@" -O "$binary" -- "$url"
    else
      fail "Install curl or wget, then rerun this installer."
    fi
  }
  printf 'Downloading Lando %s for %s...\n' "$version" "$platform" >&2
  download || fail "Could not download Lando $version for $platform. Check your connection or artifact mirror and retry."
  actual=$(hash < "$binary") || fail "Could not compute the SHA-256 checksum. Check your download and retry."
  [ "${actual%% *}" = "$digest" ] ||
    fail "SHA-256 checksum mismatch for Lando $version ($platform). Get a fresh copy from the release and retry."

  chmod +x "$binary" || fail "Cannot make the download executable. Set TMPDIR to a directory that permits execution."
  set -- meta:install
  if [ -n "${LANDO_INSTALL_DIR:-}" ]; then set -- "$@" --dir "$LANDO_INSTALL_DIR"; fi
  if [ "${LANDO_INSTALL_ALLOW_DOWNGRADE:-}" = 1 ]; then set -- "$@" --allow-downgrade; fi
  status=0
  "$binary" "$@" 2>"$tmp/install.stderr" || status=$?
  case "$status" in
    126) fail "Cannot execute the verified binary. Set TMPDIR to a directory on an executable mount and retry." ;;
    127) fail "Cannot start the verified binary. On Linux, use a distribution with a current glibc." ;;
  esac
  case "$platform:$status" in
    linux-*:1)
      case "$(cat "$tmp/install.stderr")" in
        *GLIBC_*'not found'*) fail "The system glibc is too old for this release. Upgrade your Linux distribution." ;;
      esac ;;
  esac
  cat "$tmp/install.stderr" >&2
  [ "$status" = 0 ] || exit "$status"

  setup_installed() (
    shellenv=$("$binary" shellenv --shell=posix) || exit "$?"
    set +eu
    eval "$shellenv" || exit "$?"
    command lando setup "$@"
  )
  [ "${LANDO_INSTALL_SKIP_SETUP:-}" != 1 ] || exit 0
  if [ "${LANDO_INSTALL_RUN_SETUP:-}" = 1 ]; then
    setup_installed --yes
  elif [ "${LANDO_INSTALL_NONINTERACTIVE:-}" != 1 ] && ( : < /dev/tty ) 2>/dev/null; then
    printf 'Run lando setup now? [y/N] ' > /dev/tty
    read -r answer < /dev/tty || answer=
    case "$answer" in
      [yY]|[yY][eE][sS]) setup_installed < /dev/tty ;;
    esac
  fi
)

lando_install complete
