import { canonicalJson } from "@lando/sdk/digest";
import {
  type ConfigUpgrade,
  type ConfigUpgradeAppliesTo,
  type ConfigUpgradeChange,
  type ConfigUpgradeListing,
  type NamedLandofile,
  type ServiceConfig,
  type ValidationIssuePath,
  formatValidationIssuePath,
  parseValidationIssuePath,
} from "@lando/sdk/schema";
import { getAtPath, segmentMismatch } from "../config-write/dot-path.ts";
import { hasCustomImage } from "../planner/home.ts";
import type { ConfigUpgradeStates } from "./state.ts";

/** One change for one service; `path` starts at the Landofile root. */
export interface NeededEdit {
  readonly op: ConfigUpgradeChange["op"];
  readonly path: ValidationIssuePath;
  readonly value: ConfigUpgradeChange["value"];
}

const equalJson = (left: unknown, right: unknown) =>
  left !== undefined && canonicalJson(left) === canonicalJson(right);

/** An entry's selector holds only keys, so it reads the same against every document. */
const keyPath = (selector: string): ValidationIssuePath => parseValidationIssuePath(selector) ?? [];

const applies = (
  { recipe }: NamedLandofile,
  service: ServiceConfig,
  filter: ConfigUpgradeAppliesTo,
): boolean => {
  const [type = "lando", version] = (service.type ?? "lando").split(":");
  return (
    (filter.recipes === undefined || (recipe !== undefined && filter.recipes.includes(recipe.id))) &&
    (filter.serviceTypes === undefined || filter.serviceTypes.includes(type)) &&
    (filter.versions === undefined || (version !== undefined && filter.versions.includes(version))) &&
    (filter.image === undefined || (filter.image === "custom") === hasCustomImage(service)) &&
    Object.entries(filter.fields ?? {}).every(([selector, constraint]) => {
      const value = getAtPath(service, keyPath(selector));
      return "absent" in constraint ? value === undefined : equalJson(value, constraint.equals);
    })
  );
};

/** A value the user chose, including one where a parent mapping would go, always stands. */
export const isNeeded = (landofile: NamedLandofile, { op, path, value }: NeededEdit): boolean => {
  const current = getAtPath(landofile, path);
  return op === "unset"
    ? equalJson(current, value)
    : current === undefined && segmentMismatch(landofile, path) === undefined;
};

/** The edits an upgrade still needs. Every surface reads this; an upgrade without any is done. */
export const neededEdits = (landofile: NamedLandofile, upgrade: ConfigUpgrade): readonly NeededEdit[] =>
  Object.entries(landofile.services ?? {})
    .filter(([, service]) => applies(landofile, service, upgrade.appliesTo ?? {}))
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([name]) =>
      upgrade.changes.map(({ op, path, value }) => ({
        op,
        path: ["services", name, ...keyPath(path)],
        value,
      })),
    )
    .filter((edit) => isNeeded(landofile, edit));

/** The edits as users read them, with full Landofile paths. */
export const shownChanges = (edits: readonly NeededEdit[]): readonly ConfigUpgradeChange[] =>
  edits.map(({ path, ...edit }) => ({ ...edit, path: formatValidationIssuePath(path) }));

export const listConfigUpgrades = (
  landofile: NamedLandofile,
  upgrades: readonly ConfigUpgrade[],
  states: ConfigUpgradeStates,
): readonly ConfigUpgradeListing[] => {
  const needed = upgrades.flatMap((upgrade) => {
    const changes = shownChanges(neededEdits(landofile, upgrade));
    return changes.length === 0 ? [] : [{ upgrade, changes, dismissed: states[upgrade.id] === "dismissed" }];
  });
  return needed.map((entry) => {
    const { id, reason, docsUrl } = entry.upgrade;
    const conflictsWith = entry.dismissed
      ? []
      : needed
          .filter(
            (other) =>
              !other.dismissed &&
              other.changes.some((theirs) =>
                entry.changes.some(
                  (ours) => ours.path === theirs.path && !equalJson(ours.value, theirs.value),
                ),
              ),
          )
          .map(({ upgrade }) => upgrade.id);
    return {
      id,
      reason,
      ...(docsUrl === undefined ? {} : { docsUrl }),
      status: entry.dismissed ? "dismissed" : "pending",
      changes: entry.changes,
      ...(conflictsWith.length === 0 ? {} : { conflictsWith }),
      command: `lando app:config:upgrade ${id}`,
    };
  });
};
