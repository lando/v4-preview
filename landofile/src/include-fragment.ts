import { mapFailures } from "@lando/sdk/command-result";
import { isLandofileOverride, isLandofileReset, override, valueOriginAt } from "@lando/sdk/landofile";
import { Effect, Predicate } from "effect";
import { rejectComposeKeys } from "./compose/rejections.ts";
import { composeIncludeDefaults } from "./include-compose-defaults.ts";
import type { FragmentResult, ResolveContext } from "./include-context.ts";
import { includeError, realpathOrSelf } from "./include-guard.ts";
import { resolveLandofileLoadExpressions } from "./load-expression.ts";
import { parseLandofile, withLandofileParseLayer } from "./parser.ts";
import { type PreparedOverlay, prepareOverlay } from "./pipeline/prepare.ts";
import {
  type AuthoredDocument,
  type AuthoredOverlay,
  type SourceDocument,
  emptyProvenance,
  normalizeReferencedFiles,
} from "./provenance.ts";
import { landofileValidationError } from "./validation.ts";
import type { VersionConstraintEntry } from "./version-constraint.ts";

/**
 * Compose names its own fragments with a top-level `include:` list. Rewrite it here as
 * `includes` entries, so nothing past this file knows the Compose spelling. Each entry keeps the
 * authored `include[i]` origin.
 */
const lowerComposeInclude = Effect.fnUntraced(function* (
  overlay: PreparedOverlay,
  file: string,
  documents: readonly SourceDocument[],
) {
  if (!Object.hasOwn(overlay.value, "include")) return overlay;
  const { include, ...value } = overlay.value;
  const node = valueOriginAt(overlay.origins, ["include"]);
  const children = new Map(overlay.origins.children);
  children.delete("include");
  const origins = { ...overlay.origins, children };
  if (isLandofileReset(include)) return { value, origins };
  const paths = isLandofileOverride(include) ? include.value : include;
  const invalid = (Array.isArray(paths) ? [...paths.entries()] : [[undefined, paths] as const]).flatMap(
    ([index, path]) => (typeof index === "number" && typeof path === "string" ? [] : [index]),
  );
  if (!Array.isArray(paths) || invalid.length > 0)
    return yield* landofileValidationError(
      file,
      invalid.map((index) => {
        const path = index === undefined ? ["include"] : ["include", index];
        return {
          path,
          message: "A Compose include list takes file paths.",
          suggestion: "Write include as a list of paths, such as include: [./compose.db.yml].",
          source: valueOriginAt(overlay.origins, path).source,
        };
      }),
      { documents },
    );
  const authored = isLandofileOverride(value.includes) ? value.includes.value : value.includes;
  const includes = Array.isArray(authored) ? authored : [];
  const entries = [...includes, ...paths.map((source) => ({ source, kind: "compose" }))];
  const includesNode = overlay.origins.children.get("includes") ?? { ...node, children: new Map() };
  children.set("includes", {
    ...includesNode,
    children: new Map([
      ...includesNode.children,
      ...paths.map((_path, index) => {
        const entry = valueOriginAt(overlay.origins, ["include", index]);
        return [includes.length + index, { ...entry, children: new Map([["source", entry]]) }] as const;
      }),
    ]),
  });
  return {
    value: { ...value, includes: isLandofileOverride(value.includes) ? override(entries) : entries },
    origins,
  };
});

export const parseFragment = Effect.fnUntraced(function* (
  fragment: FragmentResult & { readonly kind: "landofile" | "compose" | "tooling" },
  ctx: ResolveContext,
  layer: VersionConstraintEntry["layer"],
) {
  const parsed = yield* parseLandofile({
    file: fragment.filePath,
    content: fragment.content,
    cwd: fragment.root,
  }).pipe(mapFailures((error) => withLandofileParseLayer(error, layer)));
  const composeCheck = rejectComposeKeys(fragment.authoredSource, parsed);
  if (ctx.recorder === undefined) yield* composeCheck;
  else ctx.recorder.effectiveChecks.push(composeCheck);
  const documents: readonly SourceDocument[] = Predicate.isObjectOrArray(parsed)
    ? [
        {
          file: fragment.filePath,
          form: "yaml",
          layer,
          document: parsed,
          content: fragment.content,
          digest: fragment.digest,
          include: {
            kind: fragment.kind,
            location: fragment.locked ? "remote" : fragment.userOwned ? "user" : "app",
          },
        },
      ]
    : [];
  const resolved = yield* resolveLandofileLoadExpressions({
    value: parsed,
    source: {
      appRoot: ctx.appRoot,
      sourcePath: fragment.filePath,
      sourceRoot: fragment.root,
      layer,
    },
    policy: fragment.userOwned ? { ...ctx.loadPolicy, allowFileAccess: false } : ctx.loadPolicy,
    pendingSites: ctx.pendingSites,
    recorder: ctx.recorder,
    environmentRecorder: ctx.loadScope?.environmentRecorder,
    ...(fragment.kind === "compose" ? { defaultServiceType: "compose" } : {}),
  });
  const onRelaxedRead = ctx.onRelaxedRead;
  if (onRelaxedRead !== undefined)
    yield* Effect.forEach(resolved.relaxedReads, (read) =>
      onRelaxedRead({
        sourcePath: fragment.filePath,
        authoredPath: read.authoredPath,
        absolutePath: read.absolutePath,
        appRoot: ctx.appRoot,
      }),
    ).pipe(Effect.asVoid);
  const value = resolved.value;
  if (!Predicate.isObject(value))
    return yield* Effect.fail(
      includeError({
        message: `Include ${fragment.sourceId} did not parse to a Landofile object.`,
        source: fragment.sourceId,
        kind: "parse-failed",
      }),
    );
  if (Object.hasOwn(value, "name") || Object.hasOwn(value, "runtime") || Object.hasOwn(value, "recipe"))
    return yield* Effect.fail(
      includeError({
        message: `Include ${fragment.sourceId} must not declare top-level name:, runtime:, or recipe:.`,
        source: fragment.sourceId,
        kind: "forbidden-field",
        remediation:
          "Remove top-level name:, runtime:, and recipe: from the fragment; the including Landofile owns the app's identity and recipe options.",
      }),
    );
  // Remote snapshots live in a shared cache, not the app's bindable source tree.
  // Canonicalize both roots so Windows 8.3 / symlink aliases still rebase to portable paths.
  const composeRoots =
    fragment.kind === "compose" && fragment.remoteOrigin === undefined && !fragment.userOwned
      ? {
          appRoot:
            ctx.projectFiles === undefined
              ? yield* Effect.promise(() => realpathOrSelf(ctx.appRoot))
              : ctx.appRoot,
          sourceRoot:
            ctx.projectFiles === undefined
              ? yield* Effect.promise(() => realpathOrSelf(fragment.root))
              : fragment.root,
        }
      : undefined;
  const document = fragment.kind === "compose" ? composeIncludeDefaults(value, composeRoots) : value;
  const overlay = yield* prepareOverlay(document, { file: fragment.filePath, layer }, parsed);
  const prepared =
    fragment.kind === "compose" ? yield* lowerComposeInclude(overlay, fragment.filePath, documents) : overlay;
  return {
    value: prepared.value,
    provenance: {
      ...emptyProvenance(prepared.origins),
      documents,
      referencedFiles: normalizeReferencedFiles(resolved.dependencies),
    },
  } satisfies AuthoredDocument;
});

export const withoutIncludes = (landofile: AuthoredDocument): AuthoredOverlay => {
  const { includes: _includes, ...rest } = landofile.value;
  const { origins, disabledTooling } = landofile.provenance;
  return { value: rest, origins, disabledTooling };
};

/**
 * The document's own `lando:` constraint, or the entries a resolved tree already
 * recorded.
 */
export const ownVersionConstraintEntries = (
  document: AuthoredDocument,
  source: string,
  layer: VersionConstraintEntry["layer"],
  order: VersionConstraintEntry["order"],
): ReadonlyArray<VersionConstraintEntry> => {
  if (document.provenance.versionConstraints.length > 0) return document.provenance.versionConstraints;
  const range = document.value.lando;
  return typeof range !== "string" ? [] : [{ range, source, layer, order }];
};
