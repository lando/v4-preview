import type { ServiceBuildStepIntent } from "@lando/sdk/services";
import { phpPinnedFileAcquisition } from "./php-file-acquisition.ts";

export const PHP_WP_CLI = {
  version: "2.12.0",
  sha256: "ce34ddd838f7351d6759068d09793f26755463b4a4610a5a5c0a97b68220d85c",
  url: "https://github.com/wp-cli/wp-cli/releases/download/v2.12.0/wp-cli-2.12.0.phar",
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
