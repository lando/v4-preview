import {
  type ConfigTranslateError,
  Lando3UnsupportedRecipeError,
  LandofileValidationError,
} from "@lando/sdk/errors";
import { type LegacyDocument, isPlainRecord } from "@lando/sdk/landofile";
import { type ConfigTranslateDiagnostic, LandofileShape, ServiceConfig } from "@lando/sdk/schema";
import { serviceTypeFacts } from "@lando/service-lando";
import { SchemaAST as AST, Schema } from "effect";
import { BUILTIN_RECIPE_SNAPSHOTS } from "../core/src/recipes/builtin/snapshots.ts";
import { CATALOG, LEGACY_TYPE_ALIASES, resolveCatalogType } from "../plugins/lando3/src/catalog.ts";
import { LANDO3_SOURCE_LAYERS, lando3SourceLayerOrder } from "../plugins/lando3/src/contract.ts";
import { Lando3LandofileShape } from "../plugins/lando3/src/model.ts";
import { TOP_LEVEL_DISPOSITIONS } from "../plugins/lando3/src/top-level-dispositions.ts";
import { sourceRank } from "./report-lando3-apps-source.ts";

type Key = ConfigTranslateDiagnostic["keyPath"];
export type Parsed = ReadonlyMap<string, LegacyDocument>;
export type Finding = { readonly group: string; readonly message: string; readonly missing?: string };
const facts = serviceTypeFacts();
const recipeOptions = new Set([
  // Legacy aliases recognized by mapConfigOptions but not necessarily in v4 snapshots.
  "via",
  "composer_version",
  ...[...BUILTIN_RECIPE_SNAPSHOTS.values()].flatMap(({ optionTypes }) => Object.keys(optionTypes)),
]);
const catalogConfig = new Set(
  Object.values(CATALOG).flatMap(({ configKeys, configMounts }) => [
    ...Object.keys(configKeys ?? {}),
    ...Object.keys(configMounts ?? {}),
  ]),
);

function containers(node: AST.AST): readonly (AST.Objects | AST.Arrays)[] {
  const ast = AST.toEncoded(node);
  switch (ast._tag) {
    case "Union":
      return ast.types.flatMap(containers);
    case "Suspend":
      return containers(ast.thunk());
    case "Declaration":
      return ast.typeParameters.flatMap(containers);
    case "Objects":
    case "Arrays":
      return [ast];
    default:
      return [];
  }
}

export function publicKey(path: Key, dialect: "legacy" | "lint" = "legacy"): string {
  let nodes: readonly AST.AST[] = [dialect === "legacy" ? Lando3LandofileShape.ast : LandofileShape.ast];
  const parts: string[] = [];
  for (const [depth, key] of path.entries()) {
    // Legacy bags for Compose overrides have the same public fields as v4 services.
    if (dialect === "legacy" && path[0] === "services" && depth === 3 && path[2] === "overrides")
      nodes = [ServiceConfig.ast];
    const shapes = nodes.flatMap(containers);
    if (typeof key === "number") {
      nodes = shapes.flatMap((shape) =>
        shape._tag === "Arrays"
          ? [shape.elements[key] ?? shape.rest[0]].filter((ast) => ast !== undefined)
          : [],
      );
      parts.push("<index>");
      continue;
    }
    const objects = shapes.filter((shape) => shape._tag === "Objects");
    const fields = objects.flatMap((shape) => shape.propertySignatures.filter(({ name }) => name === key));
    const declared =
      fields.length > 0 ||
      (dialect === "legacy" &&
        ((depth === 0 && Object.hasOwn(TOP_LEVEL_DISPOSITIONS, key)) ||
          (depth === 1 && path[0] === "config" && recipeOptions.has(key)) ||
          (depth === 3 && path[0] === "services" && path[2] === "config" && catalogConfig.has(key))));
    parts.push(declared ? key : "<key>");
    // Dictionary keys are never public fields, even when a name equals a field elsewhere.
    nodes = fields.length
      ? fields.map(({ type }) => type)
      : objects.flatMap((shape) =>
          shape.indexSignatures
            .filter(({ parameter }) => Schema.is(Schema.make(parameter))(key))
            .map(({ type }) => type),
        );
  }
  return parts.join(".") || "<root>";
}

export const valueAt = (value: unknown, path: Key): unknown =>
  path.reduce<unknown>(
    (at, key) =>
      Array.isArray(at) && typeof key === "number"
        ? at[key]
        : isPlainRecord(at) && Object.hasOwn(at, key)
          ? at[key]
          : undefined,
    value,
  );

function publicVersion(document: LegacyDocument | undefined, path: Key): string | undefined {
  const recipeOption = path[0] === "config" && path.length === 2 ? path[1] : undefined;
  if (recipeOption === undefined && !(path.length === 3 && path[0] === "services" && path[2] === "type"))
    return;
  const known = (id: string) =>
    Object.hasOwn(CATALOG, id) ||
    Object.hasOwn(facts, id) ||
    Object.hasOwn(LEGACY_TYPE_ALIASES, id) ||
    resolveCatalogType(id, facts)._tag !== "unknown-type";
  if (
    recipeOption !== undefined &&
    !(
      typeof recipeOption === "string" &&
      (known(recipeOption) || ["database", "via", "webserver"].includes(recipeOption))
    )
  )
    return;
  let text = valueAt(document?.value, path);
  if (typeof text === "number") {
    let node = document?.root;
    for (const key of path) {
      if (node?.kind !== "mapping") return;
      node = node.entries.find((entry) => entry.key.text === key)?.value;
    }
    text = node?.kind === "scalar" ? node.text : undefined;
  }
  if (typeof text !== "string") return;
  const match = /^(?:([a-z][a-z0-9-]{0,38}):)?(\d{1,4}(?:\.\d{1,4}){0,3})$/u.exec(text);
  const type = match?.[1] ?? recipeOption;
  if (match !== null && typeof type === "string" && known(type)) return `${type}:${match[2]}`;
}

export function diagnosticFinding(diagnostic: ConfigTranslateDiagnostic, parsed: Parsed): Finding {
  const version = publicVersion(parsed.get(diagnostic.sourceId), diagnostic.keyPath);
  return {
    group: `${diagnostic.kind}: ${publicKey(diagnostic.keyPath)}${version === undefined ? "" : ` (${version})`}`,
    message: diagnostic.message,
    ...(diagnostic.kind === "unsupported" &&
    version !== undefined &&
    (diagnostic.keyPath[0] === "config" || resolveCatalogType(version, facts)._tag === "unsupported-version")
      ? { missing: version }
      : {}),
  };
}

export function refusalFinding(error: ConfigTranslateError, parsed: Parsed): Finding {
  const cause = error.cause;
  if (cause instanceof Lando3UnsupportedRecipeError) {
    const { keyPath, reason } = cause;
    const layer = LANDO3_SOURCE_LAYERS.find((id) => id === cause.sourceLayer);
    const document = [...parsed.values()].findLast(
      ({ file }) =>
        (layer === undefined || sourceRank(file) <= lando3SourceLayerOrder(layer)) &&
        valueAt(parsed.get(file)?.value, keyPath) !== undefined,
    );
    const version = publicVersion(document, keyPath);
    return {
      group: `${cause._tag}/${reason}: ${publicKey(keyPath)}${version === undefined ? "" : ` (${version})`}`,
      message: error.message,
      ...(reason === "invalid-option" && version !== undefined ? { missing: version } : {}),
    };
  }
  const issue = cause instanceof LandofileValidationError ? cause.issues[0] : undefined;
  const source = issue?.source;
  const document = source && "file" in source ? parsed.get(source.file) : undefined;
  const version = issue === undefined ? undefined : publicVersion(document, issue.path);
  const path = issue === undefined ? "" : publicKey(issue.path, "lint");
  const group =
    issue === undefined ? error._tag : `LandofileValidationError/${issue.kind ?? "validation"}: ${path}`;
  return {
    group: version === undefined ? group : `${group} (${version})`,
    message: error.message,
  };
}
