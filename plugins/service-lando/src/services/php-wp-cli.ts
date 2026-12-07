import type { ServiceBuildStepIntent } from "@lando/sdk/services";

export const PHP_WP_CLI = {
  version: "2.12.0",
  sha256: "ce34ddd838f7351d6759068d09793f26755463b4a4610a5a5c0a97b68220d85c",
  url: "https://github.com/wp-cli/wp-cli/releases/download/v2.12.0/wp-cli-2.12.0.phar",
} as const;

const WORDPRESS_INI = {
  path: "/usr/local/etc/php/conf.d/50-lando-wordpress.ini",
  content: "memory_limit = 512M\n",
} as const;

export const PHP_WP_CLI_STEP: ServiceBuildStepIntent = {
  id: "service-lando.php:wp-cli",
  phase: "build",
  command: ["set -eux", `printf '%s\\n' '${WORDPRESS_INI.content.trimEnd()}' > ${WORDPRESS_INI.path}`].join(
    " && ",
  ),
  user: "root",
  buildKeyInputs: {
    wpCli: { version: PHP_WP_CLI.version, sha256: PHP_WP_CLI.sha256 },
    wordpressIni: WORDPRESS_INI,
  },
  acquisitions: [
    {
      kind: "file",
      url: PHP_WP_CLI.url,
      sha256: PHP_WP_CLI.sha256,
      contextName: `php-wp-cli-${PHP_WP_CLI.version}`,
      path: "/usr/local/bin/wp",
      executable: true,
    },
  ],
};
