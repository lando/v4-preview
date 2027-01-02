import {
  isLandofileOverride,
  isLandofileReset,
  isPlainRecord,
  landofilePolicyPath,
  valueOriginAt,
} from "@lando/sdk/landofile";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import {
  collectPublicCredentialValues,
  isSecretEnvName,
  isSecretStructuralName,
  isTokenCountField,
} from "@lando/sdk/secrets";
import { Effect } from "effect";
import { prepareOverlay } from "./pipeline/prepare.ts";
import { type LandofileProvenance, type SourceDocument, emptyProvenance } from "./provenance.ts";
import { detectTemplateDirective } from "./template-render.ts";

// Pure memo of an immutable source document; not provenance, never consulted for attribution.
const sourceEligibility = new WeakMap<SourceDocument, boolean>();

/** A user-profile include stays on the user's machine, so it never counts as shared configuration. */
const eligibleSource = (source: SourceDocument): boolean => {
  const cached = sourceEligibility.get(source);
  if (cached !== undefined) return cached;
  const eligible =
    source.form === "yaml" &&
    ["base", "dist", "upstream", "canonical"].includes(source.layer) &&
    source.include?.location !== "user" &&
    detectTemplateDirective(source.content) === undefined;
  sourceEligibility.set(source, eligible);
  return eligible;
};

export const authoredSourceDocument = Effect.fnUntraced(function* (source: SourceDocument) {
  const prepared = yield* prepareOverlay(source.document, { file: source.file, layer: source.layer });
  return {
    value: prepared.value,
    provenance: { ...emptyProvenance(prepared.origins), documents: [source] },
  };
});

const at = (document: unknown, path: ValidationIssuePath): unknown => {
  let value = document;
  for (const key of path) {
    if (isLandofileOverride(value)) value = value.value;
    if (!isPlainRecord(value) && !Array.isArray(value)) return undefined;
    value = Reflect.get(value, key);
  }
  return isLandofileOverride(value) ? value.value : value;
};

/** Positive proof for one occurrence, never a search for matching bytes elsewhere. */
export const authoredLiteralAt = (
  document: Record<string, unknown>,
  provenance: LandofileProvenance | undefined,
  path: ValidationIssuePath,
): string | undefined => {
  if (provenance === undefined) return undefined;
  const origins = provenance.origins;
  const documents = provenance.documents;
  let cursor = origins;
  for (const key of path) {
    let child = cursor.children.get(key);
    if (child === undefined && typeof key === "string") {
      // Schema decoding turns environment lists into maps; retain the winning list occurrence.
      for (const [index, entry] of cursor.children) {
        if (typeof index !== "number") continue;
        const source = documents.find(
          ({ file, layer }) => file === entry.source.file && layer === entry.source.layer,
        );
        const raw = at(source?.document, entry.source.path);
        if (typeof raw === "string" && raw.startsWith(`${key}=`)) child = entry;
      }
    }
    if (child === undefined || child.deleted) return undefined;
    cursor = child;
  }
  const origin = valueOriginAt(cursor, []).source;
  const source = documents.find(({ file, layer }) => file === origin.file && layer === origin.layer);
  if (source === undefined || !eligibleSource(source)) return undefined;
  const raw = at(source.document, origin.path);
  if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") return undefined;
  let literal = String(raw);
  if (literal.includes("{{") || literal.includes("${")) return undefined;
  const key = path.at(-1);
  if (typeof origin.path.at(-1) === "number" && typeof key === "string" && literal.startsWith(`${key}=`)) {
    literal = literal.slice(key.length + 1);
  }
  const final = at(document, path);
  return (typeof final === "string" || typeof final === "number" || typeof final === "boolean") &&
    String(final) === literal
    ? literal
    : undefined;
};

const isEnvMap = (authored: ValidationIssuePath): boolean => {
  const path = landofilePolicyPath(authored);
  return (
    (path.length === 2 &&
      path[0] === "serviceDefaults" &&
      (path[1] === "environment" || path[1] === "labels")) ||
    (path.length === 2 && path[0] === "toolingDefaults" && path[1] === "env") ||
    (path.length === 3 && path[0] === "tooling" && path[2] === "env") ||
    (path.length === 5 && path[0] === "tooling" && path[2] === "cmds" && path[4] === "env") ||
    (path.length === 4 && (path[0] === "events" || path[0] === "hostEvents") && path[3] === "env") ||
    (path[0] === "services" &&
      ((path.length === 3 && (path[2] === "environment" || path[2] === "labels")) ||
        (path.length === 4 && path[2] === "build" && path[3] === "args") ||
        (path.length === 4 && path[2] === "dotenv" && path[3] === "values") ||
        (path.length === 5 && path[2] === "extensions" && path[3] === "compose" && path[4] === "labels")))
  );
};

/**
 * A map whose keys the author names things with and whose values can be text, so a key that looks secret says nothing
 * about that text. The schema marks these maps; the list is repeated here because this runs on every Landofile load.
 */
const isNamedDefinitionMap = (authored: ValidationIssuePath): boolean => {
  const path = landofilePolicyPath(authored);
  return (
    (path.length === 1 && (path[0] === "tooling" || path[0] === "pages")) ||
    (path.length === 2 && path[0] === "commandAliases" && path[1] === "custom") ||
    (path.length === 2 && path[0] === "recipe" && path[1] === "services") ||
    (path[0] === "services" &&
      ((path.length === 3 && (path[2] === "globals" || path[2] === "extra_hosts")) ||
        (path.length === 4 && path[2] === "composer" && path[3] === "packages")))
  );
};

export function* sensitiveLandofileOccurrences(
  document: unknown,
  path: ValidationIssuePath = [],
): Generator<{ readonly path: ValidationIssuePath; readonly value: string }> {
  if (isLandofileReset(document)) return;
  if (isLandofileOverride(document)) {
    yield* sensitiveLandofileOccurrences(document.value, path);
    return;
  }
  if (Array.isArray(document)) {
    for (const [index, entry] of document.entries()) {
      if (isEnvMap(path) && typeof entry === "string") {
        const equals = entry.indexOf("=");
        const name = entry.slice(0, Math.max(equals, 0));
        const value = entry.slice(equals + 1);
        if (isSecretEnvName(name) && !isTokenCountField(name, value)) yield { path: [...path, index], value };
      } else yield* sensitiveLandofileOccurrences(entry, [...path, index]);
    }
    return;
  }
  if (isPlainRecord(document)) {
    for (const [key, value] of Object.entries(document))
      yield* sensitiveLandofileOccurrences(value, [...path, key]);
    return;
  }
  if (typeof document !== "string" && typeof document !== "number" && typeof document !== "boolean") return;
  const key = path.at(-1);
  if (typeof key !== "string" || isNamedDefinitionMap(path.slice(0, -1))) return;
  const sensitive = isEnvMap(path.slice(0, -1)) ? isSecretEnvName(key) : isSecretStructuralName(key);
  if (sensitive && !isTokenCountField(key, document)) yield { path, value: String(document) };
}

export const committedSensitiveLiterals = (
  document: Record<string, unknown>,
  provenance: LandofileProvenance | undefined,
): ReadonlySet<string> => {
  const values = new Set<string>();
  for (const { path, value } of sensitiveLandofileOccurrences(document)) {
    const site = landofilePolicyPath(path);
    if (
      !(
        isEnvMap(site.slice(0, -1)) &&
        !["serviceDefaults", "hostEvents"].includes(String(site[0])) &&
        site[2] !== "build"
      ) &&
      !(site[0] === "services" && site.length === 4 && site[2] === "creds")
    )
      continue;
    const literal = authoredLiteralAt(document, provenance, path);
    const key = path.at(-1);
    if (literal === value || (typeof key === "number" && literal?.endsWith(`=${value}`))) values.add(value);
  }
  return values;
};

/** Database passwords published as their own credential's user or database name, anywhere in a Landofile. */
export const authoredPublicCredentialValues = (document: unknown): ReadonlySet<string> => {
  const publicValues = new Set<string>();
  const discover = (node: unknown, path: ValidationIssuePath): void => {
    if (isLandofileReset(node)) return;
    if (isLandofileOverride(node)) {
      discover(node.value, path);
      return;
    }
    if (Array.isArray(node)) {
      if (path.length === 1 && path[0] === "variants")
        for (const [index, entry] of node.entries()) discover(entry, [...path, index]);
      if (path.length !== 3 || path[0] !== "services" || path[2] !== "environment") return;
      const env = Object.fromEntries(
        node.flatMap((entry) => {
          if (typeof entry !== "string") return [];
          const equals = entry.indexOf("=");
          return equals < 0 ? [] : [[entry.slice(0, equals), entry.slice(equals + 1)]];
        }),
      );
      for (const value of collectPublicCredentialValues(env)) publicValues.add(value);
      return;
    }
    if (!isPlainRecord(node)) return;
    if (path.length === 2 && path[0] === "services") {
      const authoredCreds = isLandofileOverride(node.creds) ? node.creds.value : node.creds;
      const creds = isPlainRecord(authoredCreds) ? authoredCreds : undefined;
      for (const value of collectPublicCredentialValues(undefined, creds)) publicValues.add(value);
    }
    if (path.length === 3 && path[0] === "services" && path[2] === "environment") {
      for (const value of collectPublicCredentialValues(node)) publicValues.add(value);
    }
    for (const [key, value] of Object.entries(node)) discover(value, landofilePolicyPath([...path, key]));
  };
  discover(document, []);
  return publicValues;
};
