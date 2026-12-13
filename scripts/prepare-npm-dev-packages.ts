#!/usr/bin/env bun
import { resolve } from "node:path";

import { buildConfig } from "../core/build.config.ts";
import rootManifest from "../package.json";

import { writeFormattedOutput } from "./_codegen-output.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

type JsonObject = Record<string, unknown>;
type NpmDistTag = "dev" | "next";

export const releasePackageWorkspaces: ReadonlyArray<string> = [
  "sdk",
  "paths",
  "redaction",
  "state-store",
  "container-runtime",
  "git",
  "source-acquisition",
  "scaffold",
  "managed-file",
  "landofile",
  "http-client",
  "data-mover",
  "telemetry",
  "engine",
  "renderer",
  "mcp",
  "core",
  ...buildConfig.bundledPlugins.map((plugin) => plugin.path),
];

export const releasePackageNames: ReadonlyArray<string> = [
  "@lando/sdk",
  "@lando/paths",
  "@lando/redaction",
  "@lando/state-store",
  "@lando/container-runtime",
  "@lando/git",
  "@lando/source-acquisition",
  "@lando/scaffold",
  "@lando/managed-file",
  "@lando/landofile",
  "@lando/http-client",
  "@lando/data-mover",
  "@lando/telemetry",
  "@lando/engine",
  "@lando/renderer",
  "@lando/mcp",
  "@lando/core",
  ...buildConfig.bundledPlugins.map((plugin) => plugin.name),
];

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const deriveNpmDevVersion = (env: NodeJS.ProcessEnv = process.env): string => {
  const explicitVersion = env.LANDO_NPM_VERSION;
  if (explicitVersion !== undefined && explicitVersion !== "") return explicitVersion;

  const runNumber = env.GITHUB_RUN_NUMBER;
  if (runNumber === undefined || !/^\d+$/.test(runNumber)) {
    throw new Error("Set GITHUB_RUN_NUMBER or LANDO_NPM_VERSION before preparing npm dev packages.");
  }

  return `4.0.0-dev.${runNumber}`;
};

export const deriveNpmNextVersion = (env: NodeJS.ProcessEnv = process.env): string => {
  const explicitVersion = env.LANDO_NPM_VERSION;
  if (explicitVersion !== undefined && explicitVersion !== "") return explicitVersion;

  const runNumber = env.GITHUB_RUN_NUMBER;
  if (runNumber === undefined || !/^\d+$/.test(runNumber)) {
    throw new Error("Set GITHUB_RUN_NUMBER or LANDO_NPM_VERSION before preparing npm next packages.");
  }

  return `4.0.0-next.${runNumber}`;
};

const dependencyCatalog: Readonly<Record<string, string>> = rootManifest.workspaces.catalog;

const rewriteDependencyRanges = (dependencies: unknown, version: string): JsonObject | undefined => {
  if (!isObject(dependencies)) return undefined;
  return Object.fromEntries(
    Object.entries(dependencies).map(([name, range]) => {
      if (range === "workspace:*") return [name, version];
      if (range === "catalog:") {
        const catalogVersion = dependencyCatalog[name];
        if (catalogVersion === undefined) throw new TypeError(`Missing catalog version for ${name}`);
        return [name, catalogVersion];
      }
      return [name, range];
    }),
  );
};

export const preparePackageJson = (
  packageJson: JsonObject,
  version: string,
  tag: NpmDistTag = "dev",
): JsonObject => {
  const dependencies = rewriteDependencyRanges(packageJson.dependencies, version);
  const peerDependencies = rewriteDependencyRanges(packageJson.peerDependencies, version);
  const optionalDependencies = rewriteDependencyRanges(packageJson.optionalDependencies, version);
  const devDependencies = rewriteDependencyRanges(packageJson.devDependencies, version);

  return {
    ...packageJson,
    version,
    private: false,
    ...(dependencies === undefined ? {} : { dependencies }),
    ...(peerDependencies === undefined ? {} : { peerDependencies }),
    ...(optionalDependencies === undefined ? {} : { optionalDependencies }),
    ...(devDependencies === undefined ? {} : { devDependencies }),
    publishConfig: {
      ...(isObject(packageJson.publishConfig) ? packageJson.publishConfig : {}),
      access: "public",
      tag,
      provenance: true,
    },
  };
};

const writePreparedPackage = async (
  relativePath: string,
  version: string,
  tag: NpmDistTag,
): Promise<void> => {
  const packagePath = resolve(REPO_ROOT, relativePath, "package.json");
  const packageJson = (await Bun.file(packagePath).json()) as JsonObject;
  await writeFormattedOutput(
    packagePath,
    `${JSON.stringify(preparePackageJson(packageJson, version, tag), null, 2)}\n`,
  );
  console.log(`[prepare-npm-dev-packages] ${relativePath} -> ${version} (${tag})`);
};

// The full workspace surface publishes as `4.0.0-dev.N` on the `dev` dist-tag.
export const prepareNpmDevPackages = async (version = deriveNpmDevVersion()): Promise<void> => {
  for (const workspace of releasePackageWorkspaces) {
    await writePreparedPackage(workspace, version, "dev");
  }
};

// The full workspace surface publishes as `4.0.0-next.N` on the `next` dist-tag.
export const prepareNpmNextPackages = async (version = deriveNpmNextVersion()): Promise<void> => {
  for (const workspace of releasePackageWorkspaces) {
    await writePreparedPackage(workspace, version, "next");
  }
};

if (import.meta.main) {
  if (process.env.LANDO_NPM_DIST_TAG === "next") {
    await prepareNpmNextPackages();
  } else {
    await prepareNpmDevPackages();
  }
}
