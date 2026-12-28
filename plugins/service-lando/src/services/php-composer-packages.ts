import type { ServiceBuildStepIntent } from "@lando/sdk/services";

import { type PackageEntry, normalizeComposerPackages, shellSingleQuote } from "./_package-specs.ts";
import { PHP_COMPOSER_LAUNCHER } from "./php-composer-cache.ts";

export const PHP_COMPOSER_PACKAGES_STEP_ID = "service-lando.php:composer-packages" as const;

/**
 * A world-readable Composer home so global tools installed as root stay
 * usable by a non-root service user; `COMPOSER_BIN_DIR` puts the generated
 * binary proxies straight onto the image's default PATH.
 */
const COMPOSER_HOME = "/usr/local/composer";
const COMPOSER_BIN_DIR = "/usr/local/bin";

/**
 * Resolve the global Composer packages authored on `composer.packages`.
 * String and `false` composer values carry no packages.
 */
export const resolvePhpComposerPackages = (value: unknown): ReadonlyArray<PackageEntry> => {
  if (value === undefined || value === false || typeof value === "string") return [];
  if (typeof value !== "object" || Array.isArray(value)) return [];
  return normalizeComposerPackages((value as { readonly packages?: unknown }).packages);
};

const composerPackagesCommandFor = (entries: ReadonlyArray<PackageEntry>, composer: string): string =>
  [
    "set -eux",
    [
      `COMPOSER_HOME=${COMPOSER_HOME}`,
      `COMPOSER_BIN_DIR=${COMPOSER_BIN_DIR}`,
      "COMPOSER_ALLOW_SUPERUSER=1",
      "COMPOSER_NO_INTERACTION=1",
      `${composer} global require --no-progress`,
      ...entries.map(([name, constraint]) => shellSingleQuote(`${name}:${constraint}`)),
    ].join(" "),
    `chmod -R a+rX ${COMPOSER_HOME}`,
  ].join(" && ");

/**
 * Build the global Composer package install step, or `undefined` when no
 * packages were authored. `dependsOnComposerStep` is false when a custom image
 * supplies its own Composer and the Lando-managed install is skipped. Package
 * identity is the normalized list; the Composer install step hashes the pin
 * when Lando actually installs it.
 */
export const phpComposerPackagesBuildStep = (
  entries: ReadonlyArray<PackageEntry>,
  options: { readonly dependsOnComposerStep: boolean; readonly composerStepId: string },
): ServiceBuildStepIntent | undefined => {
  if (entries.length === 0) return undefined;
  return {
    id: PHP_COMPOSER_PACKAGES_STEP_ID,
    phase: "build",
    command: composerPackagesCommandFor(
      entries,
      options.dependsOnComposerStep ? PHP_COMPOSER_LAUNCHER : "composer",
    ),
    user: "root",
    ...(options.dependsOnComposerStep ? { dependsOn: [options.composerStepId] } : {}),
    buildKeyInputs: { packages: entries },
  };
};
