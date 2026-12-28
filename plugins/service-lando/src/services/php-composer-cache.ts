import { PortablePath, landoCacheStoreName } from "@lando/sdk/schema";
import type { SupportedPhpVersion } from "./default-images.ts";
import {
  PHP_COMPOSER_EXTENSION_HINT,
  phpComposerExtensionHintConstants,
} from "./php-composer-extension-hint.ts";

export const PHP_COMPOSER_CACHE_TARGET = "/var/lib/lando/composer-cache" as const;

export const PHP_COMPOSER_CACHE = {
  store: landoCacheStoreName("composer"),
  target: PortablePath.make(PHP_COMPOSER_CACHE_TARGET),
  readOnly: false,
  kind: "cache",
  key: "composer",
} as const;

/** The pinned Composer release; `/usr/local/bin/composer` is the launcher below. */
export const PHP_COMPOSER_PHAR = "/usr/local/lib/lando/composer/composer.phar" as const;
export const PHP_COMPOSER_LAUNCHER = "/usr/local/bin/composer" as const;

/**
 * `/usr/local/bin/composer`. When `COMPOSER_CACHE_DIR` points into the shared
 * cache, Composer gets a directory of its own there, keyed by its effective uid
 * and its user-namespace map: Composer creates cache entries owned by whoever
 * writes them, so a directory another user created is never reused. An
 * author's own setting is left alone; an unusable directory or an error leaves
 * Composer on its default cache with a one-line notice. When Composer fails for
 * a missing PHP extension, the launcher adds how to install it with Lando. It is
 * a PHP script, so `php -d … composer` keeps working, and Composer itself runs
 * unchanged from the pinned phar.
 */
export const phpComposerLauncherSource = (version: SupportedPhpVersion, root: string, phar: string): string =>
  [
    "#!/usr/local/bin/php",
    "<?php",
    `const LANDO_COMPOSER_CACHE_ROOT = ${phpString(root)};`,
    `const LANDO_COMPOSER_PHAR = ${phpString(phar)};`,
    phpComposerExtensionHintConstants(version),
    SELECT_CACHE,
    PHP_COMPOSER_EXTENSION_HINT,
    RUN_COMPOSER,
  ].join("\n");

const phpString = (value: string): string => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

const SELECT_CACHE = String.raw`(static function (): void {
    $root = LANDO_COMPOSER_CACHE_ROOT;
    $name = 'COMPOSER_CACHE_DIR';
    $current = getenv($name);
    if (!is_string($current) || ($current !== $root && !str_starts_with($current, $root . '/'))) {
        return;
    }
    $dir = null;
    $own = null;
    try {
        $uid = function_exists('posix_geteuid') ? posix_geteuid() : null;
        $status = $uid === null ? @file_get_contents('/proc/self/status') : false;
        if (is_string($status) && preg_match('/^Uid:\s+\d+\s+(\d+)/m', $status, $match) === 1) {
            $uid = (int) $match[1];
        }
        if ($uid !== null) {
            $map = @file_get_contents('/proc/self/uid_map');
            $words = preg_split('/\s+/', trim(is_string($map) ? $map : ''));
            $own = $root . '/' . $uid . '-' . substr(hash('sha256', implode(' ', $words === false ? [] : $words)), 0, 12);
            $stat = @lstat($own);
            if ($stat === false) {
                @mkdir($own, 0700);
                clearstatcache();
                $stat = @lstat($own);
            }
            // The root is world-writable, so use the directory only when it is
            // a real directory, not a symlink, that this uid owns.
            $usable = $stat !== false && ($stat['mode'] & 0170000) === 0040000 && $stat['uid'] === $uid;
            if ($usable && ($stat['mode'] & 0300) === 0300 && ($stat['mode'] & 0022) === 0
                && is_writable($own) && is_executable($own)) {
                $dir = $own;
            }
        }
    } catch (\Throwable) {
        $dir = null;
    }
    if ($dir === null) {
        putenv($name);
        unset($_SERVER[$name], $_ENV[$name]);
        @fwrite(STDERR, 'lando: Composer cannot use the shared package cache at ' . ($own ?? $root) . '; using the default cache.' . PHP_EOL);
        return;
    }
    putenv($name . '=' . $dir);
    $_SERVER[$name] = $dir;
    $_ENV[$name] = $dir;
})();
\Phar::loadPhar(LANDO_COMPOSER_PHAR, 'composer.phar');`;

const RUN_COMPOSER = `// Composer takes its own path from argv[0] (self-update replaces that file in
// older releases), so it must see the phar, not this launcher.
$_SERVER['argv'][0] = $argv[0] = LANDO_COMPOSER_PHAR;
require 'phar://composer.phar/bin/composer';
`;
