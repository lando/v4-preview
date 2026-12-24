import {
  type MountPlan,
  PortablePath,
  type ServiceConfig,
  type ToolingTaskShape,
  mountTargetCovers,
} from "@lando/sdk/schema";
import type { ServiceMountIntent } from "@lando/sdk/services";
import { ServiceConfigIssue, type ServiceConfigWarning } from "./_feature-helpers.ts";
import { throwAll } from "./_settings-file.ts";
import {
  PHP_XHPROF_COLLECTOR_PATH,
  PHP_XHPROF_INI_PATH,
  PHP_XHPROF_OFF_PATH,
  PHP_XHPROF_PROBE_HEADER,
  PHP_XHPROF_PROBE_PREFIX,
  PHP_XHPROF_PROBE_SERVER_KEY,
  PHP_XHPROF_URL_ENV,
  phpXhprofCollector,
  phpXhprofIni,
} from "./_xhprof-collector.ts";
import type { PhpVia } from "./default-images.ts";
import type { PhpExtensionName } from "./php-extension-catalog.ts";
import type { PhpRuntimePolicy } from "./php-runtime-policy.ts";

const authorOwnedIssue = (policy: PhpRuntimePolicy): ServiceConfigIssue | undefined => {
  const issue = (runs: string, fix: string) =>
    new ServiceConfigIssue(["xhprof"], `This PHP service ${runs}, so Lando cannot set up XHProf in it.`, {
      reason: "xhprof.author-owned-runtime",
      suggestion: fix,
    });
  switch (policy.artifactSource) {
    case "stock":
      return undefined;
    case "image":
      return issue(
        "sets its own image",
        "Remove image: to use Lando's PHP image, or remove xhprof: and install a profiler in your image.",
      );
    case "context-build":
      return issue(
        "builds its own image",
        "Remove the build context to use Lando's PHP image, or remove xhprof: and install a profiler in your Dockerfile.",
      );
    default:
      return policy.artifactSource satisfies never;
  }
};

const underDirectory = (path: string, directory: string): boolean =>
  directory.length > 0 && (path === directory || path.startsWith(`${directory.replace(/\/+$/u, "")}/`));

/** `ini` settings that would stop the collector from running, or stop the site because it cannot load. */
const iniIssues = (ini: NonNullable<ServiceConfig["ini"]>): ReadonlyArray<ServiceConfigIssue> => {
  const issues: Array<ServiceConfigIssue> = [];
  if (ini.auto_prepend_file !== undefined) {
    issues.push(
      new ServiceConfigIssue(
        ["ini", "auto_prepend_file"],
        "ini sets auto_prepend_file, which Lando manages while xhprof: is true.",
        {
          reason: "settings.managed-key",
          suggestion:
            "Remove auto_prepend_file and load that file at the top of your app's index.php instead, or set xhprof: false.",
        },
      ),
    );
  }
  const allowed = String(ini.open_basedir ?? "");
  const blocked = [PHP_XHPROF_COLLECTOR_PATH, PHP_XHPROF_OFF_PATH].filter(
    (path) => !allowed.split(":").some((directory) => underDirectory(path, directory)),
  );
  if (allowed !== "" && blocked.length > 0) {
    const missing = blocked.map((path) => path.slice(0, path.lastIndexOf("/")));
    issues.push(
      new ServiceConfigIssue(
        ["ini", "open_basedir"],
        `ini sets open_basedir without ${missing.join(" and ")}, which PHP must read while xhprof: is true. Every web request would fail.`,
        {
          reason: "xhprof.open-basedir",
          suggestion: `Set open_basedir to ${JSON.stringify([allowed, ...missing].join(":"))}, or set xhprof: false.`,
        },
      ),
    );
  }
  return issues;
};

/** The extensions `xhprof:` adds to the service's own list. Refuses a service it cannot profile. */
export const resolvePhpXhprof = (
  service: Pick<ServiceConfig, "xhprof" | "ini">,
  policy: PhpRuntimePolicy,
): ReadonlyArray<PhpExtensionName> => {
  if (service.xhprof !== true) return [];
  const authorOwned = authorOwnedIssue(policy);
  if (authorOwned !== undefined) throw authorOwned;
  throwAll(iniIssues(service.ini ?? {}));
  return ["xhprof"];
};

/** The collector and the ini file that loads it, always together: PHP fails every request when one is missing. */
export const phpXhprofMounts = (
  authoredMounts: ReadonlyArray<MountPlan>,
): ReadonlyArray<ServiceMountIntent> => {
  const files = [
    { target: PHP_XHPROF_COLLECTOR_PATH, content: phpXhprofCollector },
    { target: PHP_XHPROF_INI_PATH, content: phpXhprofIni },
  ];
  throwAll(
    authoredMounts
      .filter((mount) => files.some(({ target }) => mountTargetCovers(mount.target, target)))
      .map(
        (mount) =>
          new ServiceConfigIssue(
            ["xhprof"],
            `An authored mount at ${mount.target} would replace files xhprof: needs in /usr/local/etc/php/conf.d.`,
            {
              reason: "settings.reserved-mount",
              suggestion:
                "Mount individual files into /usr/local/etc/php/conf.d instead of the directory, or remove xhprof:.",
            },
          ),
      ),
  );
  return files.map(({ target, content }) => ({
    type: "inline",
    target: PortablePath.make(target),
    content,
    mode: 0o444,
    readOnly: true,
  }));
};

export const phpXhprofWarnings = (
  service: Pick<ServiceConfig, "xhprof" | "command" | "entrypoint">,
  via: PhpVia,
): ReadonlyArray<ServiceConfigWarning> =>
  service.xhprof === true &&
  via === "cli" &&
  service.command === undefined &&
  service.entrypoint === undefined
    ? [
        {
          reason: "xhprof.no-web-requests",
          path: ["xhprof"],
          message: "xhprof profiles web requests, and this service serves none with via: cli.",
          suggestion: "Set xhprof: true on the PHP service that serves your site, and remove it here.",
        },
      ]
    : [];

/**
 * Asks the running web server whether the collector loads, because .user.ini, .htaccess and an FPM
 * pool can each replace auto_prepend_file for web requests without the command line showing it.
 */
const statusScript = String.raw`
[, $task, $service, $via, $port, $webroot, $check] = $argv;
$collector = '${PHP_XHPROF_COLLECTOR_PATH}';
$version = phpversion('xhprof');
if ($version === false) {
    echo "XHProf not installed. Run lando rebuild to install it.\n";
    exit(1);
}
$off = is_file('${PHP_XHPROF_OFF_PATH}');
echo "XHProf $version ", $off ? 'disabled' : 'enabled', "\n";
echo "Service: $service\n";

$token = bin2hex(random_bytes(16));
$askApache = static function () use ($token, $port, $webroot): array {
    $url = "http://127.0.0.1:$port/" . (is_file("$webroot/index.php") ? 'index.php' : '');
    $request = curl_init($url);
    curl_setopt_array($request, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_PROXY => '',
        CURLOPT_TIMEOUT => 3,
        CURLOPT_HTTPHEADER => ["${PHP_XHPROF_PROBE_HEADER}: $token", 'X-Forwarded-Proto: https'],
    ]);
    $body = curl_exec($request);
    $problem = $body === false ? 'failed: ' . curl_error($request) : 'answered HTTP ' . curl_getinfo($request, CURLINFO_RESPONSE_CODE);
    return [(string) $body, "A test request to $url $problem."];
};
$askFpm = static function () use ($token, $port, $webroot): array {
    $script = "$webroot/index.php";
    if (!is_file($script)) {
        return ['', "There is no $script to send a test request to."];
    }
    $socket = @stream_socket_client("tcp://127.0.0.1:$port", $code, $error, 1);
    if ($socket === false) {
        return ['', "PHP-FPM does not answer on port $port: $error."];
    }
    stream_set_timeout($socket, 3);
    $record = static fn (int $type, string $body): string => pack('CCnnCC', 1, $type, 1, strlen($body), 0, 0) . $body;
    $size = static fn (string $text): string => strlen($text) < 128 ? chr(strlen($text)) : pack('N', strlen($text) | 0x80000000);
    $params = '';
    foreach ([
        'GATEWAY_INTERFACE' => 'CGI/1.1', 'SERVER_PROTOCOL' => 'HTTP/1.1', 'REQUEST_METHOD' => 'GET', 'SERVER_NAME' => 'localhost',
        'DOCUMENT_ROOT' => $webroot, 'SCRIPT_FILENAME' => $script, 'SCRIPT_NAME' => '/index.php', 'REQUEST_URI' => '/index.php',
        'HTTPS' => 'on', 'HTTP_HOST' => 'localhost', '${PHP_XHPROF_PROBE_SERVER_KEY}' => $token,
    ] as $name => $value) {
        $params .= $size($name) . $size($value) . $name . $value;
    }
    fwrite($socket, $record(1, pack('nCx5', 1, 0)) . $record(4, $params) . $record(4, '') . $record(5, ''));
    $body = '';
    while (strlen($header = (string) stream_get_contents($socket, 8)) === 8) {
        ['type' => $type, 'length' => $length, 'padding' => $padding] = unpack('Cversion/Ctype/nid/nlength/Cpadding', $header);
        $content = $length === 0 ? '' : stream_get_contents($socket, $length);
        if ($padding > 0) {
            stream_get_contents($socket, $padding);
        }
        if ($type === 6) {
            $body .= $content;
        } elseif ($type === 3) {
            break;
        }
    }
    return [$body, "A test request for $script did not reach it."];
};
/** The file a web request loads instead of the collector, and where that is set. */
$replacement = static function () use ($via, $webroot, $collector): ?array {
    if ($via === 'fpm') {
        $settings = @parse_ini_file("$webroot/.user.ini", false, INI_SCANNER_RAW) ?: [];
        if (isset($settings['auto_prepend_file'])) {
            return ["$webroot/.user.ini", trim($settings['auto_prepend_file'], '"\'')];
        }
    } elseif (preg_match('/^\s*php_value\s+auto_prepend_file\s+(\S+)/mi', (string) @file_get_contents("$webroot/.htaccess"), $match) === 1) {
        return ["$webroot/.htaccess", trim($match[1], '"\'')];
    }
    $current = (string) ini_get('auto_prepend_file');
    return $current === $collector ? null : ['your PHP configuration', $current];
};

if ($via === 'cli') {
    echo "Collector: installed. This service runs no web server, so nothing is profiled unless its own command serves web requests.\n";
} else {
    $probe = "${PHP_XHPROF_PROBE_PREFIX}$token";
    touch($probe);
    try {
        [$answer, $problem] = $via === 'fpm' ? $askFpm() : $askApache();
    } finally {
        unlink($probe);
    }
    if (str_contains($answer, "lando-xhprof $token")) {
        echo "Collector: loaded in web requests\n";
    } elseif (($found = $replacement()) !== null) {
        [$where, $file] = $found;
        $loads = $file === '' || strtolower($file) === 'none' ? 'turns auto_prepend_file off' : "sets auto_prepend_file to $file";
        echo "Collector: not running, so nothing is profiled. $where $loads.\n";
        echo $file === '' || strtolower($file) === 'none'
            ? "Remove that setting to profile this service.\n"
            : "Remove that setting, or add this line to $file: require_once '$collector';\n";
    } else {
        echo "Collector: not confirmed. $problem\n";
    }
}

$xhgui = (string) getenv('${PHP_XHPROF_URL_ENV}');
echo "Upload: $xhgui\n";
if ($check !== '') {
    $request = curl_init("$xhgui/");
    curl_setopt_array($request, [CURLOPT_RETURNTRANSFER => true, CURLOPT_PROXY => '', CURLOPT_CONNECTTIMEOUT => 1, CURLOPT_TIMEOUT => 2]);
    $answer = curl_exec($request);
    $status = curl_getinfo($request, CURLINFO_RESPONSE_CODE);
    if ($answer !== false && $status === 200) {
        echo "XHGui: reachable\n";
    } else {
        $name = parse_url($xhgui, PHP_URL_HOST);
        echo 'XHGui: not reachable (', $answer === false ? curl_error($request) : "HTTP $status", ")\n";
        echo "Start it with lando start -s $name, or see what went wrong with lando logs -s $name.\n";
    }
}
if ($off) {
    echo "Turn profiling on with lando $task on. It is also on again after Lando recreates this container.\n";
}
`.trim();

const toolingScript = [
  "set -eu",
  "report=$1 service=$2 via=$3 port=$4 webroot=$5 check=",
  "shift 5",
  'case "${1:-status}" in',
  `  on) rm -f ${PHP_XHPROF_OFF_PATH} ;;`,
  `  off) touch ${PHP_XHPROF_OFF_PATH} ;;`,
  "  status) check=status ;;",
  '  *) echo "Use lando $0 on, lando $0 off, or lando $0 status."; exit 1 ;;',
  "esac",
  'exec php -r "$report" -- "$0" "$service" "$via" "$port" "$webroot" "$check"',
].join("\n");

export const phpXhprofTooling = (
  service: string,
  web: { readonly via: PhpVia; readonly port: number | undefined; readonly webroot: string },
): Readonly<Record<string, ToolingTaskShape>> => {
  const task = (name: string, description: string): ToolingTaskShape => ({
    description,
    service,
    // The switch must work whichever user the web server runs as.
    user: "root",
    cmd: [
      "sh",
      "-c",
      toolingScript,
      name,
      statusScript,
      service,
      web.via,
      String(web.port ?? ""),
      web.webroot,
    ],
  });
  return {
    xhprof: task("xhprof", "Turn XHProf profiling on or off, or show its current status."),
    [`xhprof:${service}`]: task(
      `xhprof:${service}`,
      `Turn XHProf profiling on or off in ${service}, or show its current status.`,
    ),
  };
};
