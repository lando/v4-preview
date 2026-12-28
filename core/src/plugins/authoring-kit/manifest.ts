import { join } from "node:path";

import {
  type FileIoError,
  PluginAuthoringError,
  causeMessage,
  fileIoReason,
  safeFileIoError,
} from "@lando/sdk/errors";

import { MANAGED_SDK_SPECIFIER } from "./catalog.ts";
import { authoringManifestPins } from "./dependencies.ts";
import type { KitDescriptor } from "./descriptor.ts";

export interface AuthoringErrorInput {
  readonly pluginRoot: string;
  readonly message: string;
  readonly remediation: string;
  readonly packageName?: string;
  readonly expected?: string;
  readonly actual?: string;
}

export const authoringError = (input: AuthoringErrorInput): PluginAuthoringError =>
  new PluginAuthoringError(input);

/**
 * The error for a write under `pluginRoot` that the disk or its permissions refused. A missing or
 * misplaced path is a broken kit or project instead, whose own error names the file.
 */
export const refusedWrite = (pluginRoot: string, cause: unknown): FileIoError | undefined => {
  switch (fileIoReason(cause)) {
    case "unknown":
    case "not-found":
    case "invalid-path":
      return undefined;
    default:
      return safeFileIoError("persist", pluginRoot, cause);
  }
};

export interface ManagedProject {
  /** Content identity the project's vendored SDK archive is named by. */
  readonly sdkDigest: string;
  /** Declared direct dependencies, from `devDependencies` first. */
  readonly pins: ReadonlyMap<string, string>;
  /** Declared `overrides` edges, keyed by owner then dependency. */
  readonly overrides: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

const declaredOverrides = (
  groups: PackageManifestGroups,
): ReadonlyMap<string, ReadonlyMap<string, string>> => {
  const overrides = new Map<string, ReadonlyMap<string, string>>();
  for (const [owner, edges] of Object.entries(groups.overrides ?? {})) {
    if (typeof edges !== "object" || edges === null || Array.isArray(edges)) continue;
    const declared = new Map<string, string>();
    for (const [name, specifier] of Object.entries(edges)) {
      if (typeof specifier === "string") declared.set(name, specifier);
    }
    overrides.set(owner, declared);
  }
  return overrides;
};

interface PackageManifestGroups {
  readonly dependencies?: Record<string, unknown>;
  readonly devDependencies?: Record<string, unknown>;
  readonly overrides?: Readonly<Record<string, unknown>>;
}

const manifestGroups = (pluginRoot: string) =>
  Bun.file(join(pluginRoot, "package.json"))
    .text()
    .catch((cause: unknown) => {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
      throw cause;
    })
    .then((text) => {
      if (text === undefined) return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (cause) {
        throw authoringError({
          pluginRoot,
          message: `package.json in ${pluginRoot} is not valid JSON: ${causeMessage(cause)}`,
          remediation: `Correct the JSON in ${pluginRoot}/package.json, then rerun the command.`,
        });
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        return {} satisfies PackageManifestGroups;
      return parsed as PackageManifestGroups;
    });

const ownSpecifier = (groups: PackageManifestGroups, name: string): string | undefined => {
  for (const group of [groups.devDependencies, groups.dependencies]) {
    const specifier = group?.[name];
    if (typeof specifier === "string") return specifier;
  }
  return undefined;
};

/**
 * A project is Lando-managed only when it pins the SDK through Lando's vendored archive.
 * A malformed manifest is a failure of its own, never "unmanaged".
 */
export const readManagedProject = async (pluginRoot: string): Promise<ManagedProject | undefined> => {
  const groups = await manifestGroups(pluginRoot);
  if (groups === undefined) return undefined;
  const specifier = ownSpecifier(groups, "@lando/sdk");
  const sdkDigest = specifier === undefined ? undefined : MANAGED_SDK_SPECIFIER.exec(specifier)?.[1];
  if (sdkDigest === undefined) return undefined;
  const pins = new Map<string, string>();
  for (const group of [groups.devDependencies, groups.dependencies]) {
    for (const [name, specifier] of Object.entries(group ?? {})) {
      if (typeof specifier !== "string" || pins.has(name)) continue;
      pins.set(name, specifier);
    }
  }
  return { sdkDigest, pins, overrides: declaredOverrides(groups) };
};

export const sdkPinMismatch = (pluginRoot: string, expected: string, actual: string): PluginAuthoringError =>
  authoringError({
    pluginRoot,
    packageName: "@lando/sdk",
    expected,
    actual,
    message: `This plugin project vendors @lando/sdk ${actual}, but this Lando provides ${expected}.`,
    remediation: `Use the Lando build that created ${pluginRoot}, or point package.json at the SDK archive you chose yourself; Lando never rewrites that pin.`,
  });

/**
 * Every direct dependency `lando create plugin` writes must still name what this Lando
 * installs. Anything else is an author decision Lando cannot honour without silently
 * changing the project, and an ordinary package-manager install must reproduce this tree.
 */
export const validateDeclaredPins = (
  pluginRoot: string,
  project: ManagedProject,
  descriptor: KitDescriptor,
): PluginAuthoringError | undefined => {
  const pins = authoringManifestPins(descriptor);
  for (const [name, wanted] of Object.entries(pins.devDependencies)) {
    const declared = project.pins.get(name);
    if (declared === undefined)
      return authoringError({
        pluginRoot,
        packageName: name,
        expected: wanted,
        message: `package.json in ${pluginRoot} does not declare ${name}.`,
        remediation: `Add "${name}": "${wanted}" to devDependencies in ${pluginRoot}/package.json, or scaffold with \`lando create plugin\`.`,
      });
    if (declared !== wanted)
      return authoringError({
        pluginRoot,
        packageName: name,
        expected: wanted,
        actual: declared,
        message: `${pluginRoot}/package.json pins ${name}@${declared}, but this Lando installs ${wanted}.`,
        remediation: `Use the Lando build that created ${pluginRoot}, or set devDependencies["${name}"] to "${wanted}" in package.json yourself; Lando never rewrites the pin.`,
      });
  }
  for (const [owner, edges] of Object.entries(pins.overrides)) {
    for (const [name, wanted] of Object.entries(edges)) {
      const declared = project.overrides.get(owner)?.get(name);
      if (declared === wanted) continue;
      return authoringError({
        pluginRoot,
        packageName: name,
        expected: wanted,
        ...(declared === undefined ? {} : { actual: declared }),
        message:
          declared === undefined
            ? `package.json in ${pluginRoot} does not scope ${name} under overrides["${owner}"].`
            : `${pluginRoot}/package.json overrides ${owner}'s ${name} to ${declared}, but this Lando installs ${wanted}.`,
        remediation: `Set overrides["${owner}"]["${name}"] to "${wanted}" in ${pluginRoot}/package.json, or scaffold with \`lando create plugin\`; Lando never rewrites the pin.`,
      });
    }
  }
  return undefined;
};
