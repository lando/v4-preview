import { canonicalJson } from "@lando/sdk/digest";
import type {
  ConfigUpgrade,
  ConfigUpgradeAppliesTo,
  ConfigUpgradeFieldConstraint,
  NamedLandofile,
  ServiceConfig,
} from "@lando/sdk/schema";
import { getAtPath } from "../config-write/dot-path.ts";
import { hasCustomImage } from "../planner/home.ts";

export interface MatchedUpgradeService {
  readonly name: string;
  readonly service: ServiceConfig;
}

const recipeIdOf = (landofile: NamedLandofile): string | undefined => {
  const recipe = landofile.recipe;
  if (typeof recipe === "string") return recipe;
  if (recipe !== undefined && typeof recipe === "object" && "id" in recipe && typeof recipe.id === "string")
    return recipe.id;
  return undefined;
};

const parseServiceType = (type: string | undefined): { readonly id: string; readonly version?: string } => {
  if (type === undefined || type.length === 0) return { id: "lando" };
  const separator = type.lastIndexOf(":");
  if (separator <= 0) return { id: type };
  return { id: type.slice(0, separator), version: type.slice(separator + 1) };
};

const sameJson = (left: unknown, right: unknown): boolean => canonicalJson(left) === canonicalJson(right);

const fieldMatches = (service: unknown, path: string, constraint: ConfigUpgradeFieldConstraint): boolean => {
  const value = getAtPath(service, path);
  if ("absent" in constraint) return value === undefined;
  return sameJson(value, constraint.equals);
};

const applies = (
  landofile: NamedLandofile,
  service: ServiceConfig,
  filter: ConfigUpgradeAppliesTo | undefined,
): boolean => {
  if (filter === undefined) return true;
  if (filter.recipes !== undefined) {
    const recipe = recipeIdOf(landofile);
    if (recipe === undefined || !filter.recipes.includes(recipe)) return false;
  }
  const parsed = parseServiceType(service.type);
  if (filter.serviceTypes !== undefined && !filter.serviceTypes.includes(parsed.id)) return false;
  if (
    filter.versions !== undefined &&
    (parsed.version === undefined || !filter.versions.includes(parsed.version))
  )
    return false;
  if (filter.fields !== undefined) {
    for (const [path, constraint] of Object.entries(filter.fields)) {
      if (!fieldMatches(service, path, constraint)) return false;
    }
  }
  if (filter.image !== undefined) {
    const custom = hasCustomImage(service);
    if (filter.image === "stock" ? custom : !custom) return false;
  }
  return true;
};

export const matchUpgradeServices = (
  landofile: NamedLandofile,
  upgrade: ConfigUpgrade,
): ReadonlyArray<MatchedUpgradeService> => {
  const services = landofile.services ?? {};
  return Object.entries(services)
    .filter(([, service]) => applies(landofile, service, upgrade.appliesTo))
    .map(([name, service]) => ({ name, service }))
    .sort((left, right) => left.name.localeCompare(right.name));
};
