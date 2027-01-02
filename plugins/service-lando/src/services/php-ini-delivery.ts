import { ENVIRONMENT_PATH_ENTRIES_EXTENSION_KEY } from "@lando/container-runtime/environment-path-entries";
import type { ServiceConfig } from "@lando/sdk/schema";
import type { PhpRuntimePolicy } from "./php-runtime-policy.ts";

/** The directory PHP in the stock images already reads. */
export const STOCK_PHP_INI_DIRECTORY = "/usr/local/etc/php/conf.d";

/** Where Lando mounts ini files for a PHP that may read other directories. */
export const LANDO_PHP_INI_DIRECTORY = "/usr/local/share/lando/php";

export const phpIniDirectory = (
  policy: PhpRuntimePolicy,
  environment: ServiceConfig["environment"],
): string =>
  policy.artifactSource === "stock" && environment?.PHP_INI_SCAN_DIR === undefined
    ? STOCK_PHP_INI_DIRECTORY
    : LANDO_PHP_INI_DIRECTORY;

/** Makes PHP read the ini files in `directory` after its own, when it would not already. */
export const scanPhpIniDirectory = (
  service: { addExtension(key: string, value: unknown): void },
  directory: string,
): void => {
  if (directory === STOCK_PHP_INI_DIRECTORY) return;
  service.addExtension(ENVIRONMENT_PATH_ENTRIES_EXTENSION_KEY, { PHP_INI_SCAN_DIR: directory });
};
