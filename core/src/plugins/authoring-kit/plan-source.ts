import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { hostReleaseTarget } from "./catalog.ts";
import { type AuthoringKitPlan, type LockedResolution, planAuthoringKit } from "./plan.ts";

const MODULE_DIRECTORY = import.meta.dirname;
const LOCK_RESOLUTION = /^\s{4}"(?<name>[^"]+)": \["(?<specifier>[^"]+)"/u;

/**
 * Source mode packs from the checked-out workspace, so the payload matches the code the
 * developer is running. A compiled binary never takes this path.
 */
export const findWorkspaceRoot = (start: string = MODULE_DIRECTORY): string => {
  let directory = resolve(start);
  while (true) {
    if (
      existsSync(join(directory, "sdk", "package.json")) &&
      existsSync(join(directory, "node_modules", "effect", "package.json"))
    )
      return directory;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error(
    `No Lando workspace with sdk/package.json and node_modules/effect was found above ${start}.`,
  );
};

const specifierVersion = (specifier: string): string => {
  const at = specifier.lastIndexOf("@");
  return at === -1 ? specifier : specifier.slice(at + 1);
};

const specifierName = (specifier: string): string => {
  const at = specifier.lastIndexOf("@");
  return at <= 0 ? specifier : specifier.slice(0, at);
};

/** Aliased and plain resolutions, keyed by the name a workspace manifest asks for. */
export const lockedResolutions = (lockfileText: string): ReadonlyMap<string, LockedResolution> => {
  const resolutions = new Map<string, LockedResolution>();
  for (const line of lockfileText.split("\n")) {
    const groups = LOCK_RESOLUTION.exec(line)?.groups;
    if (groups?.name === undefined || groups.specifier === undefined) continue;
    resolutions.set(groups.name, {
      name: specifierName(groups.specifier),
      version: specifierVersion(groups.specifier),
    });
  }
  return resolutions;
};

export interface WorkspaceAuthoringKitOptions {
  readonly root?: string;
  readonly target?: string;
}

let defaultPlan: Promise<AuthoringKitPlan> | undefined;

/**
 * The checked-out workspace cannot change under a running process, so one process packs
 * it once; an explicit root or target always resolves on its own.
 */
export const loadWorkspaceAuthoringKit = (
  options: WorkspaceAuthoringKitOptions = {},
): Promise<AuthoringKitPlan> => {
  if (options.root !== undefined || options.target !== undefined)
    return resolveWorkspaceAuthoringKit(options);
  defaultPlan ??= resolveWorkspaceAuthoringKit(options);
  return defaultPlan;
};

const resolveWorkspaceAuthoringKit = async (
  options: WorkspaceAuthoringKitOptions,
): Promise<AuthoringKitPlan> => {
  const root = options.root ?? findWorkspaceRoot();
  const locked = lockedResolutions(await Bun.file(join(root, "bun.lock")).text());
  return planAuthoringKit({
    target: options.target ?? hostReleaseTarget(),
    sdkDirectory: join(root, "sdk"),
    requireDeclarationReceipt: true,
    packageDirectory: async (name) => {
      const directory = join(root, "node_modules", name);
      if (!existsSync(join(directory, "package.json")))
        throw new Error(
          `The workspace dependency tree has no ${name}. Run \`bun install\` (or \`bun run bootstrap\`) in ${root}.`,
        );
      return directory;
    },
    checkLockedResolution: (name, resolution) => {
      const declared = locked.get(name);
      if (declared === undefined)
        throw new Error(`bun.lock has no resolution for ${name}; run \`bun install\` in ${root}.`);
      if (declared.name !== resolution.name || declared.version !== resolution.version)
        throw new Error(
          `Installed ${name} resolves to ${resolution.name}@${resolution.version}, but bun.lock records ${declared.name}@${declared.version}; run \`bun install --frozen-lockfile\` in ${root}.`,
        );
    },
  });
};
