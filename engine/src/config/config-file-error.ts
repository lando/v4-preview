import type { InvalidConfigFile } from "@lando/paths/config-sources";
import { ConfigError } from "@lando/sdk/errors";

export const configFileError = (error: InvalidConfigFile): ConfigError =>
  new ConfigError({
    message: error.message,
    path: error.path,
    remediation: error.remediation,
    line: error.line,
    column: error.column,
    cause: error.cause,
  });
