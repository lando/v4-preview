/** Where the collector and the ini file that loads it are mounted, inside PHP's own scan directory. */
export const PHP_XHPROF_COLLECTOR_PATH = "/usr/local/etc/php/conf.d/zz-lando-xhprof.php";
export const PHP_XHPROF_INI_PATH = "/usr/local/etc/php/conf.d/zz-lando-xhprof.ini";

/** While this file exists, web requests in this container are not profiled. */
export const PHP_XHPROF_OFF_PATH = "/tmp/lando-xhprof-off";
/** A status check creates a file with this prefix and a random name, which its web request must quote. */
export const PHP_XHPROF_PROBE_PREFIX = "/tmp/lando-xhprof-probe-";
export const PHP_XHPROF_PROBE_HEADER = "X-Lando-Xhprof-Probe";
export const PHP_XHPROF_PROBE_SERVER_KEY = "HTTP_X_LANDO_XHPROF_PROBE";

/** Set by the app feature that finds the app's `xhgui` service. */
export const PHP_XHPROF_URL_ENV = "LANDO_XHGUI_URL";

export const phpXhprofIni = `; Lando writes this file because this service sets xhprof: true in the Landofile.
; Switch profiling with lando xhprof on or off.
auto_prepend_file = "${PHP_XHPROF_COLLECTOR_PATH}"
`;

/**
 * Runs before every web request. It must never change a response, so it catches everything and does
 * its work after the app has finished.
 *
 * PHP ends a request by running shutdown functions, then object destructors, then flushing output.
 * The profile is sent from the last destructor: an app that prints or uses its session in a
 * destructor still can, and an exit() inside an app's shutdown function cannot skip it.
 */
export const phpXhprofCollector = String.raw`<?php
// Lando mounts this file because this service sets xhprof: true in the Landofile.
// It profiles each web request and sends the result to the app's xhgui service.
namespace Lando;

if (\PHP_SAPI !== 'cli' && \PHP_SAPI !== 'phpdbg' && !\class_exists(XhprofCollector::class, false)) {
    final class XhprofCollector
    {
        private const SERVER_FIELDS = [
            'REQUEST_METHOD', 'SERVER_NAME', 'REQUEST_TIME', 'REQUEST_TIME_FLOAT', 'DOCUMENT_ROOT', 'SCRIPT_NAME',
        ];

        private static string $xhgui;
        private static float $started;
        private static array $server;
        private static string $uri;
        private static ?self $pending = null;

        private function __construct(private bool $last)
        {
        }

        public static function start(): void
        {
            self::answerStatusCheck();
            self::$xhgui = (string) \getenv('${PHP_XHPROF_URL_ENV}');
            if (self::$xhgui === '' || !\function_exists('xhprof_enable') || @\is_file('${PHP_XHPROF_OFF_PATH}')) {
                return;
            }
            self::$started = \microtime(true);
            // Read now: apps rewrite $_SERVER. Nothing outside this list ever leaves the container.
            self::$server = \array_intersect_key($_SERVER, \array_flip(self::SERVER_FIELDS));
            self::$uri = (string) ($_SERVER['REQUEST_URI'] ?? '/');
            \register_shutdown_function([self::class, 'atShutdown']);
            \xhprof_enable(\XHPROF_FLAGS_CPU | \XHPROF_FLAGS_MEMORY);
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
            try {
                $problem = self::finish();
            } catch (\Throwable $error) {
                $problem = $error->getMessage();
            }
            if ($problem !== null) {
                \error_log("Lando did not save this request's profile to XHGui at " . self::$xhgui . ": $problem");
            }
        }

        private static function finish(): ?string
        {
            $profile = \xhprof_disable();
            if (!\is_array($profile) || !isset($profile['main()'])) {
                return 'the app stopped XHProf itself.';
            }
            if (\function_exists('session_status') && \session_status() === \PHP_SESSION_ACTIVE) {
                \session_write_close();
            }
            if (\function_exists('fastcgi_finish_request')) {
                \fastcgi_finish_request();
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
            [$path, $query] = \explode('?', self::$uri, 2) + [1 => ''];
            $path = (string) \preg_replace('~^[a-z][a-z0-9+.-]*://[^/]*~i', '', $path);
            $path = $path === '' ? '/' : $path;
            $names = $query === '' ? [] : \array_map(static function (string $pair): string {
                [$name, $value] = \explode('=', $pair, 2) + [1 => ''];
                // Without a value this could be a bare token rather than a name.
                return \trim($value, '=') === '' ? '*' : "$name=*";
            }, \explode('&', $query));
            $body = \json_encode([
                'profile' => $profile,
                'meta' => [
                    'url' => $path . ($names === [] ? '' : '?' . \implode('&', $names)),
                    'simple_url' => $path,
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
