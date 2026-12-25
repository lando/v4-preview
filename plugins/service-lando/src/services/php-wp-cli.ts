import type { ServiceBuildStepIntent } from "@lando/sdk/services";
import type { InlineFileMount } from "./_inline-mounts.ts";
import { phpPinnedFileAcquisition } from "./php-file-acquisition.ts";

export const PHP_WP_CLI = {
  version: "3.0.1",
  sha256: "9fa301a5a49818abc77f5a0c70656978487cefc53150c1abc3ac2562d733a161",
  url: "https://github.com/wp-cli/wp-cli/releases/download/v3.0.1/wp-cli-3.0.1.phar",
} as const;

export const PHP_WP_CLI_STEP: ServiceBuildStepIntent = {
  id: "service-lando.php:wp-cli",
  phase: "build",
  command: "WP_CLI_ALLOW_ROOT=1 wp --version",
  user: "root",
  buildKeyInputs: { wpCli: { version: PHP_WP_CLI.version, sha256: PHP_WP_CLI.sha256 } },
  acquisitions: [
    phpPinnedFileAcquisition({ tool: "wp-cli", ...PHP_WP_CLI, path: "/usr/local/bin/wp", executable: true }),
  ],
};

/**
 * WP-CLI cannot see Apache's modules from the command line, so `wp rewrite ... --hard`
 * writes `.htaccess` only when its config lists `mod_rewrite`. A project `wp-cli.yml`
 * still merges over this global config.
 */
export const PHP_WP_CLI_APACHE_CONFIG: InlineFileMount = {
  target: "/usr/share/lando/wp-cli/config.yml",
  content: "apache_modules:\n  - mod_rewrite\n",
};
