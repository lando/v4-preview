import { URL_CHECK_USER_AGENT } from "@lando/sdk/schema";

/**
 * PHP's own scan directory. Everything XHProf reads in the container is here: PHP loads only `*.ini`
 * from it, and no volume can cover it, so a file written here belongs to one container.
 */
export const PHP_XHPROF_DIRECTORY = "/usr/local/etc/php/conf.d";
export const PHP_XHPROF_COLLECTOR_PATH = `${PHP_XHPROF_DIRECTORY}/zz-lando-xhprof.php`;
export const PHP_XHPROF_INI_PATH = `${PHP_XHPROF_DIRECTORY}/zz-lando-xhprof.ini`;

/** On profiles every web request. Off profiles only the requests that carry the trigger. */
export type PhpXhprofState = "on" | "off";

/**
 * Files `lando xhprof on` and `lando xhprof off` leave in the running container. Without them the
 * container is in the state its Landofile names, so a new container starts there.
 */
export const PHP_XHPROF_SWITCH_PATHS = {
  on: `${PHP_XHPROF_DIRECTORY}/zz-lando-xhprof-on`,
  off: `${PHP_XHPROF_DIRECTORY}/zz-lando-xhprof-off`,
} as const satisfies Record<PhpXhprofState, string>;

/** A web request with this query parameter, POST field, or cookie is profiled, and a script with this environment variable. */
export const PHP_XHPROF_TRIGGER = "XHPROF_TRIGGER";

/** A status check creates a file with this prefix and a random name, which its web request must quote. */
export const PHP_XHPROF_PROBE_PREFIX = `${PHP_XHPROF_DIRECTORY}/zz-lando-xhprof-probe-`;
export const PHP_XHPROF_PROBE_HEADER = "X-Lando-Xhprof-Probe";
export const PHP_XHPROF_PROBE_SERVER_KEY = "HTTP_X_LANDO_XHPROF_PROBE";

/** Set by the app feature that finds the app's `xhgui` service. */
export const PHP_XHPROF_URL_ENV = "LANDO_XHGUI_URL";

export const phpXhprofIni = `; Lando writes this file because this service sets xhprof: in the Landofile.
auto_prepend_file = "${PHP_XHPROF_COLLECTOR_PATH}"
`;

/**
 * Runs before every web request and every PHP script. It must never change what they answer or print,
 * so it catches everything and does its work after the app has finished.
 *
 * PHP ends a request by running shutdown functions, then object destructors, then flushing output.
 * The profile is sent from the last destructor: an app that prints or uses its session in a
 * destructor still can, and an exit() inside an app's shutdown function cannot skip it.
 */
export const phpXhprofCollector = (start: PhpXhprofState): string => String.raw`<?php
// Lando mounts this file because this service sets xhprof: in the Landofile.
// It profiles web requests and scripts and sends the results to the app's xhgui service.
// On: every web request. Off: only web requests that carry ${PHP_XHPROF_TRIGGER}.
// Either way, a script is profiled only when its environment sets ${PHP_XHPROF_TRIGGER}.
namespace Lando;

if (
    \PHP_SAPI !== 'phpdbg'
    && (\PHP_SAPI !== 'cli' || (string) \getenv('${PHP_XHPROF_TRIGGER}') !== '')
    && !\class_exists(XhprofCollector::class, false)
) {
    final class XhprofCollector
    {
        private const SERVER_FIELDS = [
            'REQUEST_METHOD', 'SERVER_NAME', 'REQUEST_TIME', 'REQUEST_TIME_FLOAT', 'DOCUMENT_ROOT', 'SCRIPT_NAME',
        ];
        /** A script's $_SERVER also holds its whole environment, so the other names could be anything there. */
        private const SCRIPT_FIELDS = ['REQUEST_TIME', 'REQUEST_TIME_FLOAT', 'SCRIPT_NAME'];

        private static string $xhgui;
        private static float $started;
        private static int $process;
        private static array $server;
        /** Without and with the query parameter names. XHGui groups runs by the first. */
        private static array $url;
        private static ?self $pending = null;

        private function __construct(private bool $last)
        {
        }

        public static function start(): void
        {
            $script = \PHP_SAPI === 'cli';
            if (!$script) {
                self::answerStatusCheck();
            }
            if (!($script ? self::runsScriptFile() : self::wantsRequest())) {
                return;
            }
            self::$xhgui = (string) \getenv('${PHP_XHPROF_URL_ENV}');
            if (self::$xhgui === '' || !\function_exists('xhprof_enable')) {
                return;
            }
            self::$started = \microtime(true);
            self::$process = (int) \getmypid();
            // Read now: apps rewrite $_SERVER. Nothing outside these lists ever leaves the container.
            self::$server = $script
                ? ['REQUEST_METHOD' => 'CLI'] + \array_intersect_key($_SERVER, \array_flip(self::SCRIPT_FIELDS))
                : \array_intersect_key($_SERVER, \array_flip(self::SERVER_FIELDS));
            self::$url = $script ? self::scriptName() : self::requestUrl();
            \register_shutdown_function([self::class, 'atShutdown']);
            \xhprof_enable(\XHPROF_FLAGS_CPU | \XHPROF_FLAGS_MEMORY);
        }

        private static function wantsRequest(): bool
        {
            if (isset($_GET['${PHP_XHPROF_TRIGGER}']) || isset($_POST['${PHP_XHPROF_TRIGGER}']) || isset($_COOKIE['${PHP_XHPROF_TRIGGER}'])) {
                return true;
            }
            // Lando's own check of the app's URLs is not a request anyone wants to read about.
            return ${start === "on" ? "!" : ""}@\is_file('${PHP_XHPROF_SWITCH_PATHS[start === "on" ? "off" : "on"]}')
                && ($_SERVER['HTTP_USER_AGENT'] ?? '') !== '${URL_CHECK_USER_AGENT}';
        }

        /** Code from standard input or an interactive shell has no file, and so no name to show. */
        private static function runsScriptFile(): bool
        {
            return ($_SERVER['SCRIPT_FILENAME'] ?? '') !== '';
        }

        /** The script, and its command when the first argument reads like one. Other arguments can hold secrets. */
        private static function scriptName(): array
        {
            $command = (string) ($_SERVER['argv'][1] ?? '');
            $name = \basename((string) $_SERVER['SCRIPT_FILENAME'])
                . (\preg_match('/^[a-z]+(?:[:_-][a-z]+)*$/D', $command) === 1 ? " $command" : '');
            return [$name, $name];
        }

        private static function requestUrl(): array
        {
            [$path, $query] = \explode('?', (string) ($_SERVER['REQUEST_URI'] ?? '/'), 2) + [1 => ''];
            $path = (string) \preg_replace('~^[a-z][a-z0-9+.-]*://[^/]*~i', '', $path);
            $path = $path === '' ? '/' : $path;
            $names = [];
            foreach ($query === '' ? [] : \explode('&', $query) as $pair) {
                [$name, $value] = \explode('=', $pair, 2) + [1 => ''];
                // PHP reads several spellings as one name, such as XHPROF.TRIGGER and XHPROF_TRIGGER[].
                \parse_str($pair, $parsed);
                if (!isset($parsed['${PHP_XHPROF_TRIGGER}'])) {
                    // Without a value this could be a bare token rather than a name.
                    $names[] = \trim($value, '=') === '' ? '*' : "$name=*";
                }
            }
            return [$path, $path . ($names === [] ? '' : '?' . \implode('&', $names))];
        }

        /** Tells lando xhprof status that this file runs in web requests. */
        private static function answerStatusCheck(): void
        {
            $probe = (string) ($_SERVER['${PHP_XHPROF_PROBE_SERVER_KEY}'] ?? '');
            if (\preg_match('/^[0-9a-f]{32}$/D', $probe) === 1 && @\is_file('${PHP_XHPROF_PROBE_PREFIX}' . $probe)) {
                echo "lando-xhprof $probe";
                exit;
            }
        }

        /**
         * A fatal error skips the destructors of every object that exists by then, so the first
         * object is created here. Its destructor creates the second while PHP runs destructors,
         * which puts that one behind all the app's objects.
         */
        public static function atShutdown(): void
        {
            self::$pending = new self(false);
        }

        public function __destruct()
        {
            if (!$this->last) {
                self::$pending = new self(true);
                return;
            }
            // A forked child inherits this object. Only the process that started profiling sends the profile.
            if (\getmypid() !== self::$process) {
                return;
            }
            try {
                $problem = self::finish();
            } catch (\Throwable $error) {
                $problem = $error->getMessage();
            }
            if ($problem !== null) {
                \error_log("Lando did not save this profile to XHGui at " . self::$xhgui . ": $problem");
            }
        }

        private static function finish(): ?string
        {
            $profile = \xhprof_disable();
            if (!\is_array($profile) || !isset($profile['main()'])) {
                return 'the app stopped XHProf itself.';
            }
            // Free the session and the visitor before the upload. PHP ends open output buffers after
            // this, and a callback on one can still write to the session or throw, so then both wait.
            // PHP gives every buffer without a callback this one name.
            if (\array_diff(\ob_list_handlers(), ['default output handler']) === []) {
                if (\function_exists('session_status') && \session_status() === \PHP_SESSION_ACTIVE) {
                    \session_write_close();
                }
                if (\function_exists('fastcgi_finish_request')) {
                    \fastcgi_finish_request();
                }
            }
            // The app's own error handler must not hear about anything below.
            \set_error_handler(static fn (): bool => true);
            try {
                return self::send($profile);
            } finally {
                \restore_error_handler();
            }
        }

        private static function send(array $profile): ?string
        {
            if (!\function_exists('curl_init')) {
                return 'the PHP curl extension is not loaded.';
            }
            \set_time_limit(0);
            \ini_set('memory_limit', '-1');
            $limit = \trim((string) \ini_get('memory_limit'));
            $bytes = (int) $limit * (['k' => 1 << 10, 'm' => 1 << 20, 'g' => 1 << 30][\strtolower(\substr($limit, -1))] ?? 1);
            if ($bytes > 0 && \memory_get_usage() + 600 * \count($profile) > $bytes) {
                return 'it lists ' . \count($profile) . " function calls, too many for PHP's memory_limit of $limit, which this server does not let Lando raise.";
            }
            foreach ($profile as $call => $_) {
                if (\str_contains((string) $call, self::class)) {
                    unset($profile[$call]);
                }
            }
            $body = \json_encode([
                'profile' => $profile,
                'meta' => [
                    'url' => self::$url[1],
                    'simple_url' => self::$url[0],
                    'get' => new \stdClass(),
                    'env' => new \stdClass(),
                    'SERVER' => self::$server,
                    // XHGui joins the two with a dot, so the microseconds need their leading zeros.
                    'request_ts_micro' => ['sec' => (int) self::$started, 'usec' => \substr(\sprintf('%.6F', self::$started), -6)],
                ],
            ], \JSON_INVALID_UTF8_SUBSTITUTE | \JSON_PARTIAL_OUTPUT_ON_ERROR | \JSON_UNESCAPED_SLASHES);
            unset($profile);
            if (!\is_string($body)) {
                return \json_last_error_msg() . '.';
            }
            $upload = \curl_init(self::$xhgui . '/run/import');
            \curl_setopt_array($upload, [
                \CURLOPT_POST => true,
                \CURLOPT_POSTFIELDS => $body,
                \CURLOPT_HTTPHEADER => ['Content-Type: application/json', 'Expect:'],
                \CURLOPT_RETURNTRANSFER => true,
                \CURLOPT_PROXY => '',
                \CURLOPT_NOSIGNAL => true,
                \CURLOPT_CONNECTTIMEOUT_MS => 500,
                // Usually milliseconds; XHGui needs longer to store a large profile.
                \CURLOPT_TIMEOUT => 3 + \intdiv(\strlen($body), 1 << 20),
            ]);
            $answer = \curl_exec($upload);
            if ($answer === false) {
                return \curl_error($upload) . '.';
            }
            $status = \curl_getinfo($upload, \CURLINFO_RESPONSE_CODE);
            return $status === 200 ? null : "it answered HTTP $status.";
        }
    }

    try {
        XhprofCollector::start();
    } catch (\Throwable $error) {
        \error_log('Lando could not start XHProf: ' . $error->getMessage());
        unset($error);
    }
}
`;
