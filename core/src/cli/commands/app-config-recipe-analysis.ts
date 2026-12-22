import { dirname } from "node:path";
import { findDiscoveredLandofilePath } from "@lando/engine/services/landofile-live";
import { isBareRecipeReference, validateLandofileRecipeProvenance } from "@lando/sdk/recipes";
import type { LandofileRecipeProvenance } from "@lando/sdk/schema";
import { Effect, Result } from "effect";

export const CANONICAL_LANDOFILE = ".lando.yml";
export const PROGRAMMATIC_LANDOFILE = ".lando.ts";

export const applyServiceMap = (path: string, serviceMap: ReadonlyMap<string, string>): string => {
  const prefix = "services.";
  if (serviceMap.size === 0 || !path.startsWith(prefix)) return path;
  const rest = path.slice(prefix.length);
  const dot = rest.indexOf(".");
  const bracket = rest.indexOf("[");
  const end = Math.min(dot === -1 ? rest.length : dot, bracket === -1 ? rest.length : bracket);
  const current = serviceMap.get(rest.slice(0, end));
  return current === undefined ? path : `${prefix}${current}${rest.slice(end)}`;
};

export const renderCurrentValue = (value: unknown): string =>
  value === undefined ? "(absent)" : (JSON.stringify(value) ?? "null");

export const generatedServiceNames = (rendered: unknown): ReadonlySet<string> => {
  if (typeof rendered !== "object" || rendered === null) return new Set();
  const services = (rendered as { readonly services?: unknown }).services;
  if (typeof services !== "object" || services === null || Array.isArray(services)) return new Set();
  return new Set(Object.keys(services as Record<string, unknown>));
};

/** Independently readable identity and options when only the service map is unusable. */
export const provenanceWithoutServiceMap = (raw: unknown): LandofileRecipeProvenance | undefined => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const rest = Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "services"));
  const retried = validateLandofileRecipeProvenance(rest);
  if (Result.isFailure(retried) || isBareRecipeReference(retried.success)) return undefined;
  return retried.success;
};

export const discoverRecipeAnalysisRoot = (cwd: string) =>
  findDiscoveredLandofilePath(cwd).pipe(
    Effect.map((found) => ({ appRoot: found.appRoot, dualForm: false })),
    Effect.catchTag("LandofileFormConflictError", (error) =>
      Effect.succeed({ appRoot: dirname(error.yamlPath), dualForm: true }),
    ),
  );
