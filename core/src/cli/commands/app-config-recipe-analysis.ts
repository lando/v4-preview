import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { findDiscoveredLandofilePath } from "@lando/engine/services/landofile-live";
import { type ExpressionTemplate, parseLandofileValueEither } from "@lando/sdk/expressions";
import { isPlainRecord, landofilePolicyPath } from "@lando/sdk/landofile";
import {
  isBareRecipeReference,
  renderRecipeSnapshot,
  selectRecipeVariants,
  validateLandofileRecipeProvenance,
} from "@lando/sdk/recipes";
import {
  type LandofileRecipeProvenance,
  type RecipeSnapshot,
  type ValidationIssuePath,
  formatValidationIssuePath,
  parseValidationIssuePath,
} from "@lando/sdk/schema";
import { Effect, Result } from "effect";

export const CANONICAL_LANDOFILE = ".lando.yml";
export const PROGRAMMATIC_LANDOFILE = ".lando.ts";

export const renderForDocument = (
  snapshot: RecipeSnapshot,
  options: LandofileRecipeProvenance["options"],
  document: unknown,
) => {
  const rendered = renderRecipeSnapshot(snapshot, options);
  if (Result.isFailure(rendered)) return Result.fail(rendered.failure.message);
  if (isPlainRecord(document) && Object.hasOwn(document, "variants")) return Result.succeed(rendered.success);
  return selectRecipeVariants(rendered.success, { ...snapshot.defaults, ...options });
};

const variants = (document: unknown): readonly unknown[] =>
  isPlainRecord(document) && Array.isArray(document.variants) ? document.variants : [];

/** A missing occurrence has no writable location, even if its old index is occupied. */
export const recipePaths = (generated: unknown, authored: unknown, services: ReadonlyMap<string, string>) => {
  const entries = new Map<unknown, number[]>();
  for (const [index, entry] of variants(authored).entries()) {
    if (!isPlainRecord(entry)) continue;
    const indices = entries.get(entry.when) ?? [];
    indices.push(index);
    entries.set(entry.when, indices);
  }
  const occurrences = new Map<unknown, number>();
  const indices = variants(generated).map((entry) => {
    if (!isPlainRecord(entry)) return undefined;
    const occurrence = occurrences.get(entry.when) ?? 0;
    occurrences.set(entry.when, occurrence + 1);
    return entries.get(entry.when)?.[occurrence];
  });
  const segments = (path: ValidationIssuePath) => {
    const mapped = [...path];
    if (path[0] === "variants") {
      const index = typeof path[1] === "number" ? indices[path[1]] : undefined;
      if (index === undefined) return undefined;
      mapped[1] = index;
    }
    const relative = landofilePolicyPath(path);
    const [root, owner] = relative;
    if (root === "services" && typeof owner === "string")
      mapped[path.length - relative.length + 1] = services.get(owner) ?? owner;
    return mapped;
  };
  const path = (text: string) => {
    const parts = parseValidationIssuePath(text);
    const mapped = parts && segments(parts);
    return mapped && formatValidationIssuePath(mapped);
  };
  return { segments, path };
};

// Rewrite only the head member of a services path, never a quoted literal or another scope.
const mappedReads = (node: unknown, services: ReadonlyMap<string, string>): unknown => {
  if (Array.isArray(node)) return node.map((child) => mappedReads(child, services));
  if (!isPlainRecord(node)) return node;
  if (node.kind === "Path" && node.head === "services" && Array.isArray(node.segments)) {
    const [head, ...tail] = node.segments;
    if (isPlainRecord(head) && (head.type === "prop" || head.type === "key")) {
      const key = head.type === "prop" ? "name" : "key";
      const name = head[key];
      if (typeof name === "string")
        return {
          ...node,
          segments: [
            { ...head, [key]: services.get(name) ?? name },
            ...tail.map((child) => mappedReads(child, services)),
          ],
        };
    }
  }
  return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, mappedReads(child, services)]));
};

export const matchesRecipeExpression = (
  current: unknown,
  expected: ExpressionTemplate,
  services: ReadonlyMap<string, string>,
) => {
  if (typeof current !== "string") return false;
  const actual = parseLandofileValueEither(current, { filePath: CANONICAL_LANDOFILE });
  return (
    Result.isSuccess(actual) &&
    isDeepStrictEqual(actual.success, services.size ? mappedReads(expected, services) : expected)
  );
};

export const renderCurrentValue = (value: unknown): string =>
  value === undefined ? "(absent)" : (JSON.stringify(value) ?? "null");

export const generatedServiceNames = (rendered: unknown): ReadonlySet<string> => {
  const names = new Set<string>();
  for (const layer of [
    rendered,
    ...variants(rendered).map((entry) => (isPlainRecord(entry) ? entry.config : undefined)),
  ]) {
    if (isPlainRecord(layer) && isPlainRecord(layer.services))
      for (const name of Object.keys(layer.services)) names.add(name);
  }
  return names;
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
