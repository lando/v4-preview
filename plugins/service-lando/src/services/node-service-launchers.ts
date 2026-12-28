import type { ServiceLaunchers } from "@lando/sdk/services";

import { stockNodeCommand } from "./node-binaries.ts";
import type { NodePackageManagerName } from "./node-package-manager.ts";

/** Argv prefix that runs a local package bin through the selected manager. */
const nodeLocalPrefix = (
  manager: NodePackageManagerName | undefined,
  catalogOwned: boolean,
): readonly [string, ...string[]] => {
  if (manager === "pnpm") return catalogOwned ? [...stockNodeCommand("pnpm"), "exec"] : ["pnpm", "exec"];
  if (manager === "yarn") return catalogOwned ? [...stockNodeCommand("yarn"), "run"] : ["yarn", "run"];
  // npm, Bun (unprovisioned), or no declaration: npm exec against node_modules/.bin.
  return catalogOwned ? [...stockNodeCommand("npm"), "exec", "--no", "--"] : ["npm", "exec", "--no", "--"];
};

/**
 * Install with the selected manager, then `run` the package script that follows
 * the marker. npm needs `--` before script args so they are not npm's own flags.
 *
 * `exec` replaces the install shell so the supervisor signals the manager directly.
 */
const nodeInstallRunPrefix = (
  manager: Exclude<NodePackageManagerName, "bun"> | undefined,
): readonly [string, ...string[]] => {
  const selected = manager ?? "npm";
  const binary = stockNodeCommand(selected).join(" ");
  const install = selected === "npm" ? `${binary} install --no-audit --no-fund` : `${binary} install`;
  const run = `exec ${binary} run "$script"${selected === "npm" ? " --" : ""} "$@"`;
  return ["sh", "-c", [`${install} || exit $?`, "script=$1", "shift", run].join("\n"), "node-install-run"];
};

/**
 * Service-type launchers for Node.
 * - `:node-local` on every Node service (catalog or BYO; Bun falls back to npm exec).
 * - `:node-install-run` only for catalog-owned Node with npm, pnpm, Yarn, or no
 *   declaration (npm). Not for BYO images/builds and not for a Bun pin.
 */
export const nodeServiceLaunchers = (input: {
  readonly catalogOwned: boolean;
  readonly manager: NodePackageManagerName | undefined;
}): ServiceLaunchers => ({
  ":node-local": nodeLocalPrefix(input.manager, input.catalogOwned),
  ...(input.catalogOwned && input.manager !== "bun"
    ? { ":node-install-run": nodeInstallRunPrefix(input.manager) }
    : {}),
});
