import type { ServiceBuildStepIntent } from "@lando/sdk/services";
import type { SupportedPhpVersion } from "./default-images.ts";

export const PHP_BASELINE_STEP_ID = "service-lando.php:baseline" as const;
export const PHP_BASELINE_INI_PATH = "/usr/local/etc/php/conf.d/10-lando-baseline.ini";

interface PhpIniSetting {
  readonly setting: string;
  readonly value: string;
}

/**
 * post_max_size exceeds upload_max_filesize to fit form fields; memory_limit exceeds post_max_size.
 * The last three are what php.ini-development ships; the official images install no php.ini.
 */
export const PHP_DEVELOPMENT_DEFAULTS: ReadonlyArray<PhpIniSetting> = [
  { setting: "memory_limit", value: "512M" },
  { setting: "post_max_size", value: "128M" },
  { setting: "upload_max_filesize", value: "100M" },
  { setting: "opcache.revalidate_freq", value: "0" },
  { setting: "max_execution_time", value: "90" },
  { setting: "max_input_vars", value: "10000" },
  { setting: "output_buffering", value: "4096" },
  { setting: "short_open_tag", value: "Off" },
  { setting: "request_order", value: "GP" },
];

export interface PhpSecurityBaselineEntry extends PhpIniSetting {
  readonly advisoryUrl: string;
  /**
   * Catalog versions whose stock base lacks the fix. Apply to every catalog version:
   * a stale local base may predate the fix. Delete the entry when no version remains.
   */
  readonly unpatchedVersions: readonly [SupportedPhpVersion, ...SupportedPhpVersion[]];
}

export const PHP_SECURITY_BASELINE: ReadonlyArray<PhpSecurityBaselineEntry> = [
  // CVE-2026-115560 (GHSA-658j-r8rw-q6mx); patched releases default this to 0; PHP 8.1 is end-of-life with no fix.
  {
    setting: "session.upload_progress.enabled",
    value: "0",
    advisoryUrl: "https://www.php.net/archive/2026.php#2026-10-23-1",
    unpatchedVersions: ["8.1"],
  },
];

const commentSafe = (value: string): string => {
  if (value.includes("'") || value.includes("\n")) {
    throw new Error("PHP baseline comments cannot contain quotes or newlines");
  }
  return value;
};

const settingSafe = (value: string): string => {
  if (!/^[A-Za-z][A-Za-z0-9._]*$/u.test(value)) {
    throw new Error(`Invalid PHP ini setting ${JSON.stringify(value)}`);
  }
  return value;
};

const valueSafe = (value: string): string => {
  if (!/^[A-Za-z0-9._-]+$/u.test(value)) {
    throw new Error(`Invalid PHP ini value ${JSON.stringify(value)}`);
  }
  return value;
};

const iniLine = ({ setting, value }: PhpIniSetting): string =>
  `${settingSafe(setting)} = ${valueSafe(value)}`;

export const renderPhpBaselineIni = (): string => {
  const lines: Array<string> = ["; Lando-managed PHP baseline", ...PHP_DEVELOPMENT_DEFAULTS.map(iniLine)];
  for (const entry of PHP_SECURITY_BASELINE) {
    lines.push(`; Advisory: ${commentSafe(entry.advisoryUrl)}`);
    lines.push(iniLine(entry));
  }
  return `${lines.join("\n")}\n`;
};

const shellSingleQuote = (value: string): string => {
  if (value.includes("'")) {
    throw new Error("PHP baseline ini lines cannot contain single quotes");
  }
  return `'${value}'`;
};

export const phpBaselineIniCommand = (content: string, path = PHP_BASELINE_INI_PATH): string => {
  const lines = content.replace(/\n$/u, "").split("\n");
  return `printf '%s\\n' ${lines.map(shellSingleQuote).join(" ")} > ${path}`;
};

export const phpBaselineBuildStep = (): ServiceBuildStepIntent => {
  const content = renderPhpBaselineIni();
  return {
    id: PHP_BASELINE_STEP_ID,
    phase: "build",
    command: ["set -eux", phpBaselineIniCommand(content)].join(" && "),
    user: "root",
    buildKeyInputs: { phpBaseline: { path: PHP_BASELINE_INI_PATH, content } },
  };
};
