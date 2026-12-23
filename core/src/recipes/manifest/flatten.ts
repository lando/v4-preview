import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { BUNDLED_RECIPES } from "@lando/scaffold/bundled-recipes";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { RecipeExtendsError, RecipeManifestValidationError, type RecipeSourceError } from "@lando/sdk/errors";
import { type LandoCommandWarning, type RecipeSource, validationIssue } from "@lando/sdk/schema";
import type { SourceSession } from "@lando/source-acquisition";
import { Effect } from "effect";
import type {
  RecipeTransportEvidence,
  ResolvedAuthoredSource,
  ResolvedRecipeSource,
} from "../resolved-source-types";
import { localParentPath, parentNotFound, readLocalParent } from "../source-parent-local";
import { validateRecipeSourceObject } from "../source-parse";
import { recipePathEscapes } from "../source-support";
import type { RecipeTsConsent } from "../ts-consent";
import type { RecipeTsError } from "../ts-loader";
import { composeRecipeSources } from "./merge";
import type { RecipeDeclarationOrigin } from "./origins";
import { detectRemoteScheme, readRemoteParent } from "./parent-source";

export const MAX_RECIPE_EXTENDS_DEPTH = 3;

export interface FlattenRecipeContext {
  readonly onWarn?: (warning: LandoCommandWarning) => void | Promise<void>;
  readonly hops: number;
  readonly chain: readonly string[];
  /** Required when any hop may resolve a remote parent (git/npm/registry). */
  readonly sources?: SourceSession;
  /** Aborts in-flight remote parent acquisition when the caller is cancelled. */
  readonly signal?: AbortSignal;
  readonly registryUrl?: string;
  readonly allowRecipeTs?: boolean;
  readonly recipeTsConsent: RecipeTsConsent;
  readonly jailRoot?: string;
  readonly evaluation?: "declarative" | "typescript";
  readonly content?: string;
  readonly transport?: RecipeTransportEvidence;
}

type FlattenError = RecipeExtendsError | RecipeTsError | RecipeManifestValidationError | RecipeSourceError;

const isRemote = (ref: string) => detectRemoteScheme(ref) !== undefined;
const isLocal = (ref: string) => isAbsolute(ref) || /^(?:\.\.?\/|~\/)/u.test(ref);

const readParent = Effect.fnUntraced(function* (ref: string, source: string, ctx: FlattenRecipeContext) {
  if (isRemote(ref)) {
    if (ctx.sources === undefined) {
      return yield* Effect.die(
        new RecipeExtendsError({
          message: `Recipe parent "${ref}" requires a source session for remote acquisition.`,
          chain: [...ctx.chain, ref],
          kind: "parent-not-found",
          remediation:
            "Internal defect: remote recipe extends ran without a scoped SourceSession. Report this as a Lando bug.",
        }),
      );
    }
    return yield* readRemoteParent(
      ref,
      {
        sources: ctx.sources,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        ...(ctx.onWarn === undefined ? {} : { onWarn: ctx.onWarn }),
        ...(ctx.registryUrl === undefined ? {} : { registryUrl: ctx.registryUrl }),
      },
      ctx.chain,
    );
  }
  if (isLocal(ref)) return yield* readLocalParent(ref, source, ctx);
  const entry = BUNDLED_RECIPES.find((recipe) => recipe.id === ref);
  if (entry === undefined) return yield* Effect.fail(parentNotFound(ref, ctx.chain));
  return {
    source: entry.source,
    authoredSource: entry.authoredSource,
    content: entry.manifestYaml,
    evaluation: "declarative" as const,
  };
});

const flattenRaw = Effect.fnUntraced(function* (
  source: string,
  value: RecipeSource,
  ctx: FlattenRecipeContext,
): Effect.fn.Return<ResolvedRecipeSource, FlattenError> {
  let origin: RecipeDeclarationOrigin = { kind: "bundled", id: value.id };
  if (isAbsolute(source)) {
    origin = yield* Effect.tryPromise({
      try: async () => {
        const root = await realpath(dirname(source));
        const acquisitionRoot = ctx.jailRoot === undefined ? undefined : await realpath(ctx.jailRoot);
        if (
          acquisitionRoot !== undefined &&
          (recipePathEscapes(root, acquisitionRoot) ||
            recipePathEscapes(await realpath(source), acquisitionRoot))
        )
          throw parentNotFound(source, ctx.chain);
        return {
          kind: "directory" as const,
          root,
          file: join(root, basename(source)),
          ...(acquisitionRoot === undefined ? {} : { acquisitionRoot }),
        };
      },
      catch: () => parentNotFound(source, ctx.chain),
    });
  }
  const evaluation = ctx.evaluation ?? "declarative";
  if (evaluation === "typescript" && ctx.allowRecipeTs === false)
    return yield* Effect.fail(
      new RecipeManifestValidationError({
        source,
        message: "Remote recipe trees cannot evaluate TypeScript.",
        issues: [validationIssue(["extends"], "Remote extends hops load YAML only.")],
      }),
    );
  const { extends: _extends, ...portableSource } = value;
  const declaration: ResolvedAuthoredSource = {
    value,
    origin,
    evaluation,
    ...(origin.kind === "directory" && evaluation === "declarative" && ctx.content !== undefined
      ? { authoredYaml: { form: "plain-yaml", content: ctx.content } }
      : {}),
    evidence: {
      contentDigest: `sha256:${sha256Hex(canonicalJson(portableSource))}`,
      ...(ctx.content === undefined ? {} : { rawDigest: `sha256:${sha256Hex(ctx.content)}` }),
      ...(ctx.transport === undefined ? {} : { transport: ctx.transport }),
    },
  };
  const ref = value.extends;
  if (ref === undefined) return composeRecipeSources([], declaration);
  const identity = isLocal(ref)
    ? yield* Effect.tryPromise({
        try: () => realpath(localParentPath(ref, source)),
        catch: () => parentNotFound(ref, ctx.chain),
      })
    : ref;
  const chain = [...ctx.chain, identity];
  if (ctx.chain.includes(identity) || ctx.hops >= MAX_RECIPE_EXTENDS_DEPTH) {
    const kind = ctx.chain.includes(identity) ? "cycle" : "depth";
    return yield* Effect.fail(
      new RecipeExtendsError({
        message: `Recipe extends chain has a ${kind} violation.`,
        chain,
        kind,
        remediation: `Remove cycles and keep extends chains within ${MAX_RECIPE_EXTENDS_DEPTH} hops.`,
      }),
    );
  }
  const parent = yield* readParent(ref, source, ctx);
  const remote = isRemote(ref);
  const parentRoot = "acquisitionRoot" in parent ? parent.acquisitionRoot : undefined;
  const transport = "transport" in parent ? parent.transport : isLocal(ref) ? ctx.transport : undefined;
  const { transport: _transport, ...inheritedContext } = ctx;
  const authored =
    "authoredSource" in parent
      ? parent.authoredSource
      : yield* validateRecipeSourceObject(parent.source, parent.parsed);
  const ancestors = yield* flattenRaw(parent.source, authored, {
    ...inheritedContext,
    hops: ctx.hops + 1,
    chain,
    content: parent.content,
    evaluation: parent.evaluation,
    ...(remote ? { allowRecipeTs: false } : {}),
    ...(parentRoot === undefined ? {} : { jailRoot: parentRoot }),
    ...(transport === undefined ? {} : { transport }),
  });
  return composeRecipeSources(ancestors.sources, declaration);
});

export type FlattenRecipeOptions = Partial<FlattenRecipeContext> &
  Pick<FlattenRecipeContext, "recipeTsConsent">;

export const flattenRecipe = (source: string, parsed: RecipeSource, ctx: FlattenRecipeOptions) =>
  flattenRaw(source, parsed, {
    ...ctx,
    hops: ctx.hops ?? 0,
    chain: ctx.chain ?? [isAbsolute(source) ? dirname(source) : source],
  });
