import { LANDO_DOCS_URL } from "@lando/sdk/schema";
import type { SupportedPhpVersion } from "./default-images.ts";
import { installablePhpExtensions } from "./php-extension-catalog.ts";

const BUILD_STEP_GUIDE = `${LANDO_DOCS_URL}guides/services/php-customization/#install-an-extension-lando-doesnt-list`;

/**
 * Constants `PHP_COMPOSER_EXTENSION_HINT` reads. They depend on the PHP version alone, never on the
 * app or service, because the launcher is part of the image build key.
 */
export const phpComposerExtensionHintConstants = (version: SupportedPhpVersion): string =>
  [
    `const LANDO_PHP_EXTENSIONS = '${installablePhpExtensions(version).join(" ")}';`,
    `const LANDO_PHP_EXTENSION_GUIDE = '${BUILD_STEP_GUIDE}';`,
  ].join("\n");

/**
 * PHP that prints how to add an extension in Lando after Composer fails because one is missing.
 *
 * Composer loads two classes at the moment such a failure happens, so an autoloader placed in front
 * of Composer's own reads the names from the call stack:
 * - `SolverProblemsException`, thrown by the solver that holds the problems;
 * - `UnicodeString`, first needed to draw the box around an uncaught exception. `composer require`
 *   and `create-project` throw one, before solving, when no version fits this PHP.
 * A run that succeeds loads neither. If a Composer release changes this, nothing is printed.
 */
export const PHP_COMPOSER_EXTENSION_HINT = String.raw`(static function (): void {
    $autoload = 'phar://composer.phar/vendor/autoload.php';
    if (!is_file($autoload)) {
        return;
    }
    require $autoload;
    // Composer reruns itself without Xdebug; the rerun has to come through this launcher too.
    if (extension_loaded('xdebug')) {
        (new \Composer\XdebugHandler\XdebugHandler('Composer'))->setMainScript(__FILE__)->check();
    }
    $required = [];
    $unnamed = false;
    spl_autoload_register(static function (string $class) use (&$required, &$unnamed): void {
        try {
            if ($class === 'Composer\DependencyResolver\SolverProblemsException') {
                foreach (debug_backtrace(DEBUG_BACKTRACE_PROVIDE_OBJECT | DEBUG_BACKTRACE_IGNORE_ARGS) as $frame) {
                    if (!($frame['object'] ?? null) instanceof \Composer\DependencyResolver\Solver) {
                        continue;
                    }
                    foreach ((fn (): array => $this->problems)->call($frame['object']) as $problem) {
                        foreach (array_merge(...array_values($problem->getReasons())) as $rule) {
                            $required[] = (string) $rule->getRequiredPackage();
                        }
                    }
                    return;
                }
            } elseif ($class === 'Symfony\Component\String\UnicodeString') {
                foreach (debug_backtrace() as $frame) {
                    $error = $frame['args'][0] ?? null;
                    if ($frame['function'] === 'doRenderThrowable' && $error instanceof \Throwable) {
                        preg_match_all('/ requires (ext-\S+) .*but it is not present/', $error->getMessage(), $match);
                        array_push($required, ...$match[1]);
                        $unnamed = str_ends_with($error->getMessage(), 'PHP extensions and Composer version.');
                        return;
                    }
                }
            }
        } catch (\Throwable) {
        }
    }, true, true);
    register_shutdown_function(static function () use (&$required, &$unnamed): void {
        try {
            // Composer writes "Zend OPcache" as ext-zend-opcache; Lando and php -m users write opcache.
            $plain = static fn (string $name): string =>
                (string) preg_replace('/^(?:ext_)?(?:zend_)?/', '', strtr(strtolower($name), ' -', '__'));
            $missing = array_unique(array_map($plain, preg_grep('/^ext-/i', $required) ?: []));
            $missing = array_diff($missing, array_map($plain, get_loaded_extensions()));
            sort($missing);
            if ($missing === [] && !$unnamed) {
                return;
            }
            $service = getenv('LANDO_SERVICE_FROM') ?: getenv('LANDO_SERVICE_NAME') ?: '<service>';
            $key = 'services' . (preg_match('/^[\w-]+$/', $service) === 1 ? ".$service" : "[\"$service\"]");
            $add = static fn (string $name): string => "  lando app:config:set '$key.extensions[+]' $name";
            if ($missing === []) {
                $lines = [
                    'Lando: if Composer says above that a PHP extension is missing, add it on your host and run Composer again:',
                    '',
                    $add('<extension>'),
                    '  lando start',
                ];
            } else {
                $installable = array_intersect($missing, explode(' ', LANDO_PHP_EXTENSIONS));
                $other = array_diff($missing, $installable, ['xdebug']);
                $commands = array_map($add, $installable);
                if (in_array('xdebug', $missing, true)) {
                    $commands[] = "  lando app:config:set '$key.xdebug' true --type boolean";
                }
                $lines = ['Lando: the ' . $service . ' service does not have ' . (count($missing) === 1 ? 'this PHP extension' : 'these PHP extensions') . ': ' . implode(', ', $missing) . '.'];
                if ($other !== []) {
                    $lines[] = 'Install ' . implode(', ', $other) . ' with a build step: ' . LANDO_PHP_EXTENSION_GUIDE;
                }
                if ($commands !== []) {
                    array_push($lines, 'Run this on your host, then run Composer again:', '', ...$commands);
                    $lines[] = '  lando start';
                }
            }
            fwrite(STDERR, PHP_EOL . implode(PHP_EOL, $lines) . PHP_EOL);
        } catch (\Throwable) {
        }
    });
})();
`;
