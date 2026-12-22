import { isDeepStrictEqual } from "node:util";
import { getAtPath, setAtPath, unsetAtPath } from "@lando/engine/config-write/dot-path";
import { dotPath } from "@lando/engine/landofile/recipe-sites";
import { parseLandofileValueEither } from "@lando/sdk/expressions";
import { inertLandofilePath, isPlainRecord, landofilePolicyPath } from "@lando/sdk/landofile";
import type { RecipeMigrationHunk } from "@lando/sdk/schema";
import { Result } from "effect";
import { matchesRecipeExpression, recipePaths } from "./app-config-recipe-analysis.ts";

/** Compare complete authoring expressions, not a matching substring. */
export const matchesGenerated = (
  current: unknown,
  generated: unknown,
  services: ReadonlyMap<string, string> = new Map(),
): boolean => {
  if (typeof current === "string" && typeof generated === "string" && generated.includes("{{")) {
    const expected = parseLandofileValueEither(generated, { filePath: ".lando.yml" });
    return Result.isSuccess(expected) && matchesRecipeExpression(current, expected.success, services);
  }
  return isDeepStrictEqual(current, generated);
};

/** Only publish a textual rewrite if parsing proves it changed exactly the intended path nodes. */
export const mappedExpression = (value: unknown, services: ReadonlyMap<string, string>): unknown => {
  if (
    !services.size ||
    typeof value !== "string" ||
    !value.includes("{{") ||
    matchesGenerated(value, value, services)
  )
    return value;
  const candidate = value.replace(/\bservices\.([\w-]+)/gu, (read, name: string) => {
    const mapped = services.get(name);
    return mapped === undefined ? read : `services.${mapped}`;
  });
  return matchesGenerated(candidate, value, services) ? candidate : undefined;
};

const getBySegments = (root: unknown, segments: readonly (string | number)[]): unknown => {
  let cursor: unknown = root;
  for (const segment of segments) {
    if (typeof segment === "number") {
      if (!Array.isArray(cursor)) return undefined;
      cursor = cursor[segment];
    } else {
      if (!isPlainRecord(cursor) || !Object.hasOwn(cursor, segment)) return undefined;
      cursor = cursor[segment];
    }
  }
  return cursor;
};

const setBySegments = (root: unknown, segments: readonly (string | number)[], value: unknown): unknown => {
  if (segments.length === 0) return value;
  const [head, ...rest] = segments;
  if (head === undefined) return value;
  if (typeof head === "number") {
    const clone = Array.isArray(root) ? [...root] : [];
    clone[head] = setBySegments(clone[head], rest, value);
    return clone;
  }
  const clone = isPlainRecord(root) ? { ...root } : {};
  clone[head] = setBySegments(clone[head], rest, value);
  return clone;
};

type Segments = readonly (string | number)[];
type RenameHunk = Extract<RecipeMigrationHunk, { readonly kind: "rename" }>;
type RenameContext = {
  readonly document: unknown;
  readonly renderedOld: unknown;
  readonly renderedNew: unknown;
  readonly serviceMap: ReadonlyMap<string, string>;
};

const serviceRename = (hunk: RenameHunk) => {
  if (/^services\.[^.[]+$/.test(hunk.old) && /^services\.[^.[]+$/.test(hunk.new)) {
    return { old: hunk.old.slice(9), next: hunk.new.slice(9) };
  }
};

const visitRenameSites = (
  tree: unknown,
  visitors: {
    readonly dependencyMap: (value: Readonly<Record<string, unknown>>, segments: Segments) => void;
    readonly scalar: (value: string, segments: Segments, isReference: boolean) => void;
  },
): void => {
  const visit = (value: unknown, segments: Segments): void => {
    if (inertLandofilePath(segments)) return;
    const relative = landofilePolicyPath(segments);
    const isDependencyField =
      relative.length === 3 && relative[0] === "services" && relative[2] === "depends_on";
    if (isDependencyField) {
      if (isPlainRecord(value)) visitors.dependencyMap(value, segments);
      else if (Array.isArray(value)) {
        value.forEach((entry: unknown, index) => {
          if (typeof entry === "string") visitors.scalar(entry, [...segments, index], true);
        });
      }
    } else if (Array.isArray(value)) {
      value.forEach((entry: unknown, index) => {
        visit(entry, [...segments, index]);
      });
    } else if (isPlainRecord(value)) {
      for (const [key, entry] of Object.entries(value)) visit(entry, [...segments, key]);
    } else if (typeof value === "string") {
      const isReference =
        relative.at(-1) === "service" || (relative.length === 1 && relative[0] === "primary");
      if (isReference || value.includes("{{")) visitors.scalar(value, segments, isReference);
    }
  };
  visit(tree, []);
};

/** Stage a service move and snapshot-declared reference rewrites on a private tree. */
export const renameMigrationService = (
  hunk: RenameHunk,
  context: RenameContext,
): { readonly kind: "applied"; readonly document: unknown } | { readonly kind: "blocking" } => {
  const paths = recipePaths(context.renderedOld, context.document, context.serviceMap);
  const source = paths.path(hunk.old);
  const target = paths.path(hunk.new);
  if (source === undefined || target === undefined) return { kind: "blocking" };
  let document = context.document;
  let blocked = false;
  const rename = serviceRename(hunk);
  const afterSegments = (segments: Segments): Segments => {
    const path = dotPath(segments);
    return path === hunk.old || path.startsWith(`${hunk.old}.`)
      ? [...hunk.new.split("."), ...segments.slice(2)]
      : segments;
  };
  visitRenameSites(context.renderedOld, {
    dependencyMap(value, segments) {
      if (rename === undefined || !Object.hasOwn(value, rename.old)) return;
      const mapped = paths.segments(segments);
      if (!mapped) {
        blocked = true;
        return;
      }
      const oldKey = source.slice(9);
      const newKey = target.slice(9);
      const current = getBySegments(document, mapped);
      const next = getBySegments(context.renderedNew, [...afterSegments(segments), rename.next]);
      if (
        next === undefined ||
        !isPlainRecord(current) ||
        !Object.hasOwn(current, oldKey) ||
        Object.hasOwn(current, newKey) ||
        !matchesGenerated(current[oldKey], value[rename.old])
      ) {
        blocked = true;
        return;
      }
      const renamed = Object.fromEntries(
        Object.entries(current).map(([key, entry]) => [key === oldKey ? newKey : key, entry]),
      );
      document = setBySegments(document, mapped, renamed);
    },
    scalar(value, segments, isReference) {
      const next = getBySegments(context.renderedNew, afterSegments(segments));
      if (matchesGenerated(value, next)) return;
      const mappedSegments = paths.segments(segments);
      if (!mappedSegments) {
        blocked = true;
        return;
      }
      const current = getBySegments(document, mappedSegments);
      const expected = isReference ? (context.serviceMap.get(value) ?? value) : value;
      const replacement =
        isReference && typeof next === "string"
          ? (context.serviceMap.get(next) ?? next)
          : mappedExpression(next, context.serviceMap);
      if (!matchesGenerated(current, expected, context.serviceMap) || replacement === undefined) {
        blocked = true;
        return;
      }
      document = setBySegments(document, mappedSegments, replacement);
    },
  });
  if (blocked) return { kind: "blocking" };
  document = setAtPath(document, target, getAtPath(document, source));
  document = unsetAtPath(document, source).next;
  if (rename !== undefined) {
    document = setAtPath(document, dotPath(["recipe", "services", rename.old]), target.slice(9));
  }
  return { kind: "applied", document };
};

/** True when the document already holds the rendered after-state, including renamed refs. */
export const renameAfterStateMatches = (hunk: RenameHunk, context: RenameContext): boolean => {
  let matches = true;
  const rename = serviceRename(hunk);
  const paths = recipePaths(context.renderedOld, context.document, context.serviceMap);
  visitRenameSites(context.renderedOld, {
    dependencyMap(value, segments) {
      // The caller compares the whole renamed service against the new snapshot.
      if (
        rename === undefined ||
        landofilePolicyPath(segments)[1] === rename.old ||
        !Object.hasOwn(value, rename.old)
      )
        return;
      const oldKey = context.serviceMap.get(rename.old) ?? rename.old;
      const newKey = context.serviceMap.get(rename.next) ?? rename.next;
      const mapped = paths.segments(segments);
      const current = mapped && getBySegments(context.document, mapped);
      const next = getBySegments(context.renderedNew, [...segments, rename.next]);
      if (
        next === undefined ||
        !isPlainRecord(current) ||
        Object.hasOwn(current, oldKey) ||
        !Object.hasOwn(current, newKey) ||
        !matchesGenerated(current[newKey], next)
      ) {
        matches = false;
      }
    },
    scalar(_value, segments) {
      const path = dotPath(segments);
      if (path === hunk.old || path.startsWith(`${hunk.old}.`)) return;
      const next = getBySegments(context.renderedNew, segments);
      const mapped = paths.segments(segments);
      const current = mapped && getBySegments(context.document, mapped);
      if (next === undefined || !matchesGenerated(current, next, context.serviceMap)) matches = false;
    },
  });
  if (rename !== undefined) {
    const mapped = getAtPath(context.document, dotPath(["recipe", "services", rename.old]));
    if (mapped !== rename.next) matches = false;
  }
  return matches;
};
