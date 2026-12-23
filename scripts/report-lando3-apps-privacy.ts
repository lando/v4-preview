import {
  type ConfigTranslateError,
  Lando3UnsupportedRecipeError,
  LandofileValidationError,
} from "@lando/sdk/errors";
import { type LegacyDocument, isPlainRecord } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { serviceTypeFacts } from "@lando/service-lando";
import {
  sourceLayerForSourcePath,
  sourceLayerOrder,
} from "../core/src/cli/commands/app-config-translate-document-set.ts";
import { CATALOG, LEGACY_TYPE_ALIASES, resolveCatalogType } from "../plugins/lando3/src/catalog.ts";

type Key = ConfigTranslateDiagnostic["keyPath"];
export type Parsed = ReadonlyMap<string, LegacyDocument>;
export type Finding = { readonly group: string; readonly message: string; readonly missing?: string };
const opaque = new Set(["additional_contexts", "env", "environment", "globals", "labels", "plugins"]);
const named = new Set(
  "args build commandAliases configFiles configs credentials depends_on events flags networks options positionals proxy secrets services storage tasks tooling volumes xdebugConfig".split(
    " ",
  ),
);
const facts = serviceTypeFacts();

export function publicKey(path: Key): string {
  let parent: string | undefined;
  let hidden = false;
  let command = false;
  return (
    path
      .map((key) => {
        if (typeof key === "number") {
          command = parent === "cmd";
          parent = undefined;
          return "<index>";
        }
        const isName = command || (parent !== undefined && (named.has(parent) || opaque.has(parent)));
        hidden ||= parent !== undefined && opaque.has(parent);
        parent = key;
        command = false;
        return isName ? "<name>" : !hidden && /^[a-zA-Z_][a-zA-Z_0-9-]{0,63}$/u.test(key) ? key : "<key>";
      })
      .join(".") || "<root>"
  );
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
  if (recipeOption === undefined && !(path[0] === "services" && path.at(-1) === "type")) return;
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
    const document = [...parsed.values()].findLast(
      ({ file }) =>
        sourceLayerOrder(sourceLayerForSourcePath(file)) <=
          sourceLayerOrder(sourceLayerForSourcePath(`.lando.${cause.sourceLayer}.yml`)) &&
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
  const path = issue === undefined ? "" : publicKey(issue.path);
  const group =
    issue === undefined ? error._tag : `LandofileValidationError/${issue.kind ?? "validation"}: ${path}`;
  return {
    group: version === undefined ? group : `${group} (${version})`,
    message: error.message,
  };
}
