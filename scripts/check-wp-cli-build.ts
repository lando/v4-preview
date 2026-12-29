import { SUPPORTED_PHP_VERSIONS, phpImageFor } from "../plugins/service-lando/src/services/default-images.ts";
import { PHP_WP_CLI, PHP_WP_CLI_STEP } from "../plugins/service-lando/src/services/php-wp-cli.ts";
import { runPhpBuildChecks } from "./php-build-check.ts";

if (import.meta.main) {
  await runPhpBuildChecks(
    SUPPORTED_PHP_VERSIONS.map((php) => ({
      subject: `WP-CLI ${PHP_WP_CLI.version}`,
      image: phpImageFor(php, "cli"),
      // A stock PHP CLI image lacks ZipArchive; Lando's PHP prerequisites install it.
      before: [
        "apt-get -qq -o APT::Update::Error-Mode=any update",
        "apt-get -qq install -y --no-install-recommends libzip-dev",
        "docker-php-ext-install zip >/tmp/lando-zip-build.log 2>&1 || { cat /tmp/lando-zip-build.log >&2; exit 1; }",
      ].join(" && "),
      step: PHP_WP_CLI_STEP,
      verify: {
        shell: [
          "export WP_CLI_ALLOW_ROOT=1",
          'version="$(wp --version)"',
          'printf "%s\\n" "$version"',
          `test "$version" = 'WP-CLI ${PHP_WP_CLI.version}'`,
          'cd "$(mktemp -d)"',
          "wp core download",
          "wp core version",
          "wp core verify-checksums",
          "printf '%s\\n' \"define('WP_HOME', 'https://wordpress.example');\" | wp config create --dbname=wordpress --dbuser=wordpress --skip-check --extra-php",
          'home="$(wp config get WP_HOME --type=constant)"',
          'printf "WP_HOME=%s\\n" "$home"',
          'test "$home" = https://wordpress.example',
        ].join("\n"),
      },
    })),
  );
}
