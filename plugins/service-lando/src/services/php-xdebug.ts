import type { ToolingTaskShape } from "@lando/sdk/schema";
import { DEBUGGER_HOST_ALIAS } from "@lando/sdk/schema";
import type { ServiceBuildStepIntent } from "@lando/sdk/services";

import { ServiceConfigIssue } from "./_feature-helpers.ts";
import type { PhpVia, SupportedPhpVersion } from "./default-images.ts";
import pins from "./php-xdebug-pins.json" with { type: "json" };

type PhpXdebugRelease = {
  readonly version: string;
  readonly sha256: string;
  readonly url: string;
};

const XDEBUG_RELEASE_BY_PHP_VERSION = pins.releases satisfies Readonly<
  Record<SupportedPhpVersion, PhpXdebugRelease>
>;

export const PHP_XDEBUG_PORT = 9003;
export const PHP_XDEBUG_CLIENT_HOST = DEBUGGER_HOST_ALIAS;
export const PHP_XDEBUG_INI = "/usr/local/etc/php/conf.d/zz-lando-xdebug.ini";

export const PHP_XDEBUG_MODES = [
  "off",
  "develop",
  "coverage",
  "debug",
  "gcstats",
  "profile",
  "trace",
] as const;

export type PhpXdebugMode = (typeof PHP_XDEBUG_MODES)[number];
export type PhpXdebug = false | { readonly mode: string };

const XDEBUG_REMEDIATION =
  'Set xdebug: true, xdebug: false, or a comma-separated Xdebug 3 mode list such as xdebug: "debug,develop".';

const isXdebugMode = (value: string): value is PhpXdebugMode =>
  (PHP_XDEBUG_MODES as ReadonlyArray<string>).includes(value);

const parseModeString = (value: string): string => {
  const tokens = value
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (tokens.includes("off")) {
    throw new ServiceConfigIssue(
      ["xdebug"],
      `Xdebug mode ${JSON.stringify(value)} installs nothing useful; "off" is the runtime toggle, not an install mode.`,
      XDEBUG_REMEDIATION,
    );
  }
  if (tokens.length === 0 || tokens.some((token) => !isXdebugMode(token))) {
    throw new ServiceConfigIssue(
      ["xdebug"],
      `Unsupported Xdebug mode ${JSON.stringify(value)}.`,
      XDEBUG_REMEDIATION,
    );
  }
  return tokens.join(",");
};

export const resolvePhpXdebug = (value: unknown): PhpXdebug => {
  if (value === undefined || value === false) return false;
  if (value === true) return { mode: "debug" };
  if (typeof value === "string") return { mode: parseModeString(value) };
  throw new ServiceConfigIssue(
    ["xdebug"],
    `Unsupported Xdebug mode ${JSON.stringify(value)}.`,
    XDEBUG_REMEDIATION,
  );
};

export const phpXdebugConfigEnv = (): Readonly<Record<string, string>> => ({
  XDEBUG_CONFIG: `client_host=${PHP_XDEBUG_CLIENT_HOST} client_port=${String(PHP_XDEBUG_PORT)}`,
});

export const phpXdebugBuildStep = (
  phpVersion: SupportedPhpVersion,
  xdebug: Exclude<PhpXdebug, false>,
): ServiceBuildStepIntent => {
  const { mode } = xdebug;
  const { version, sha256, url } = XDEBUG_RELEASE_BY_PHP_VERSION[phpVersion];
  const release = { version, sha256, url };
  const sourceDir = `/tmp/xdebug-${release.version}`;
  const command = [
    "set -eux",
    "apt-get update",
    "apt-get install -y --no-install-recommends $PHPIZE_DEPS",
    `php -r '$url = "${release.url}"; $target = "/tmp/xdebug.tgz"; if (copy($url, $target) !== true) { exit(1); } $actual = hash_file("sha256", $target); if ($actual === false || !hash_equals("${release.sha256}", $actual)) { fwrite(STDERR, "Xdebug checksum mismatch\\n"); exit(1); }'`,
    "tar -xzf /tmp/xdebug.tgz -C /tmp",
    `( cd ${sourceDir} && phpize && ./configure --enable-xdebug && make -j"$(nproc)" && make install )`,
    "docker-php-ext-enable xdebug",
    `printf "xdebug.mode=${mode}\\nxdebug.client_host=${PHP_XDEBUG_CLIENT_HOST}\\nxdebug.client_port=${String(PHP_XDEBUG_PORT)}\\n" > ${PHP_XDEBUG_INI}`,
    `rm -rf /tmp/xdebug.tgz ${sourceDir}`,
    "apt-get purge -y $PHPIZE_DEPS",
    "rm -rf /var/lib/apt/lists/*",
  ].join(" && ");

  return {
    id: "service-lando.php:xdebug",
    phase: "build",
    command,
    user: "root",
    dependsOn: ["service-lando.php:prerequisites"],
    buildKeyInputs: {
      xdebug: { ...release, phpVersion, mode },
    },
  };
};

const reloadSnippet = (via: PhpVia): string => {
  switch (via) {
    case "apache":
      return "apache2ctl graceful 2>/dev/null || kill -USR1 1 2>/dev/null || true";
    case "fpm":
      return "kill -USR2 1 2>/dev/null || true";
    case "cli":
      return "true";
    default: {
      const exhaustive: never = via;
      return exhaustive;
    }
  }
};

export const phpXdebugTooling = (
  serviceName: string,
  via: PhpVia,
  mode: string,
): Readonly<Record<string, ToolingTaskShape>> => {
  const reload = reloadSnippet(via);
  const script = [
    "set -eu",
    `ini="${PHP_XDEBUG_INI}"`,
    `mode="${mode}"`,
    "service=$1",
    "shift",
    "cmd=${1:-status}",
    "write_ini() {",
    `  printf "xdebug.mode=%s\nxdebug.client_host=%s\nxdebug.client_port=%s\n" "$1" "${PHP_XDEBUG_CLIENT_HOST}" "${String(PHP_XDEBUG_PORT)}" > "$ini"`,
    "}",
    `reload() { ${reload}; }`,
    "status() {",
    "  status_exit=0",
    `  php -r '$version = phpversion("xdebug"); if ($version === false) { echo "Xdebug not installed. Install the extension in your image.\\n"; exit(1); } $m = xdebug_info("mode"); if (!is_array($m) || count($m) === 0) { echo "Xdebug $version disabled\\n"; } else { echo "Xdebug $version enabled (" . implode(",", $m) . ")\\n"; }' || status_exit=$?`,
    '  if [ "$cmd" = status ]; then printf "Service: %s\\n" "$service"; fi',
    '  [ "$status_exit" = 0 ] || return "$status_exit"',
    `  host=$(php -r 'echo ini_get("xdebug.client_host");')`,
    `  port=$(php -r 'echo ini_get("xdebug.client_port");')`,
    '  resolved=$(getent -s files hosts -- "$host" 2>/dev/null | awk \'!seen[$1]++ { print $1 }\' | paste -sd" " - || true)',
    '  printf "Client: %s:%s%s\\n" "$host" "$port" "${resolved:+ ($resolved)}"',
    "}",
    "listener() {",
    '  if [ -z "$resolved" ]; then resolved=$(timeout 1 getent hosts -- "$host" 2>/dev/null | awk \'NR == 1 { print $1 }\' || true); fi',
    `  if php -r '$host = trim($argv[1], "[]"); $port = $argv[2]; if (filter_var($host, FILTER_VALIDATE_IP) === false) { $host = $argv[3]; } if (filter_var($host, FILTER_VALIDATE_IP) === false) { echo "Listener: TCP connection failed (host unresolved within one second)\\n"; exit(1); } if (filter_var($port, FILTER_VALIDATE_INT, ["options" => ["min_range" => 1, "max_range" => 65535]]) === false) { echo "Listener: TCP connection failed (invalid port)\\n"; exit(1); } $target = str_contains($host, ":") ? "[" . $host . "]" : $host; $socket = @stream_socket_client("tcp://" . $target . ":" . $port, $errno, $error, 1); if ($socket === false) { echo "Listener: TCP connection failed (" . ($error ?: "connection error " . $errno) . ")\\n"; exit(1); } fclose($socket); echo "Listener: TCP listener reachable\\n";' -- "$host" "$port" "\${resolved%% *}"; then return; fi`,
    `  gateway=$(getent -s files hosts -- host.lando.internal 2>/dev/null | awk 'NR == 1 { print $1 }' || true)`,
    `  if [ "$host" = "${PHP_XDEBUG_CLIENT_HOST}" ] && [ -n "$gateway" ] && [ "\${resolved%% *}" = "$gateway" ] && uname -r | grep -qi microsoft; then`,
    '    printf "%s\\n" "If your IDE runs on Windows, run lando config set debugger.host windows, then lando start."',
    `  elif [ -n "$host" ] && { [ "$host" != "${PHP_XDEBUG_CLIENT_HOST}" ] || { [ -n "$resolved" ] && [ -n "$gateway" ] && [ "\${resolved%% *}" != "$gateway" ]; }; }; then`,
    '    printf "%s\\n" "If this is your IDE address, check that the IDE is listening on this port and its firewall permits connections from the service."',
    "  else",
    '    printf "%s\\n" "Check that your IDE is listening on the client address and port shown above."',
    "  fi",
    "}",
    'case "$cmd" in',
    '  on) write_ini "$mode"; reload; status ;;',
    "  off) write_ini off; reload; status ;;",
    '  status) status; if [ "$#" -gt 0 ]; then listener; fi ;;',
    '  *) echo "Use lando $0 on, lando $0 off, or lando $0 status."; exit 1 ;;',
    "esac",
  ].join("\n");

  const task = (name: string, description: string): ToolingTaskShape => ({
    description,
    service: serviceName,
    // Admin task: it rewrites the PHP configuration and reloads the server,
    // so it keeps root even when user commands default to the project user.
    user: "root",
    cmd: ["sh", "-c", script, name, serviceName],
  });
  const serviceTask = `xdebug:${serviceName}`;
  return {
    xdebug: task("xdebug", "Turn Xdebug on or off, or show its current status."),
    [serviceTask]: task(serviceTask, `Turn Xdebug on or off in ${serviceName}, or show its current status.`),
  };
};
