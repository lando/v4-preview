import { tryPromiseSettled } from "@lando/sdk/abortable-promise";
import { mapFailures } from "@lando/sdk/command-result";
import { RecipeSourceError } from "@lando/sdk/errors";
import { compileRecipeSource } from "@lando/sdk/recipes";
import type { InteractionServiceShape } from "@lando/sdk/services";
import { type SourceSession, displaySource } from "@lando/source-acquisition";
import { Effect } from "effect";
import type { InitAppOptions } from "../cli/commands/init";
import type { ParsedInitSourceFlags } from "../cli/commands/init-source";
import { interruptOnAbort } from "../cli/interrupt-on-abort";
import { compileDiagnostic } from "./compile-diagnostics.ts";
import { resolveGitRecipeSource } from "./git-source";
import type { FlattenRecipeOptions } from "./manifest/flatten";
import { resolveNpmRecipeSource } from "./npm-source";
import { resolveRegistryRecipeSource } from "./registry-source";
import { resolveRecipeSource } from "./resolved-source";
import { type ResolvedRecipe, resolveRecipeRef } from "./source";
import { resolveTarballRecipeSourceEffect } from "./tarball-source";

export const parseResolvedRecipe = Effect.fnUntraced(function* (
  resolved: ResolvedRecipe,
  context: FlattenRecipeOptions,
) {
  const resolution = yield* interruptOnAbort(resolveRecipeSource(resolved, context), context.signal);
  const { files: _files, ...questionnaireSource } = resolution.source;
  const origin = resolution.sources.at(-1)?.origin;
  const questionnaire = yield* Effect.fromResult(
    compileRecipeSource(questionnaireSource, {
      sourceKind: origin?.kind === "bundled" ? "bundled" : "local",
      packageName:
        origin?.kind === "bundled"
          ? `@lando/recipe-${questionnaireSource.id}`
          : (questionnaireSource.package ?? "local"),
      assets: [],
      configLayers: resolution.configLayers.map(({ value }) => value),
    }),
  ).pipe(mapFailures((error) => compileDiagnostic(resolution, error)));
  return { resolved, resolution, questionnaire };
});

const combineSignal = (outer: AbortSignal | undefined, inner: AbortSignal): AbortSignal =>
  outer === undefined ? inner : AbortSignal.any([outer, inner]);

export const acquireInitRecipe = Effect.fnUntraced(function* (
  options: InitAppOptions,
  flags: ParsedInitSourceFlags,
  recipeRef: string,
  interaction: InteractionServiceShape | undefined,
) {
  const sources = options.sources;
  const requireSources = (): Effect.Effect<SourceSession, RecipeSourceError> =>
    sources !== undefined
      ? Effect.succeed(sources)
      : Effect.fail(
          new RecipeSourceError({
            message: "Remote recipe acquisition requires a SourceSession spanning the init lifecycle.",
            source: displaySource(recipeRef),
            kind: "cache",
            remediation: "Open a source session before preparing a remote recipe.",
          }),
        );

  const { onWarn } = options;
  const parse = (resolved: ResolvedRecipe) =>
    parseResolvedRecipe(resolved, {
      ...(sources === undefined ? {} : { sources }),
      ...(options.registryUrl === undefined ? {} : { registryUrl: options.registryUrl }),
      ...(onWarn === undefined ? {} : { onWarn }),
      recipeTsConsent: options.recipeTsConsent,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  const path = flags.path === undefined ? {} : { path: flags.path };
  switch (flags.source) {
    case "git": {
      const session = yield* requireSources();
      const ref = options.ref ?? flags.ref;
      const resolved = yield* tryPromiseSettled({
        try: (signal) =>
          resolveGitRecipeSource({
            url: flags.url ?? "",
            sources: session,
            signal: combineSignal(options.signal, signal),
            ...path,
            ...(ref === undefined ? {} : { ref }),
            ...(onWarn === undefined ? {} : { onWarn }),
          }),
        catch: (cause) => cause,
      });
      return yield* parse(resolved);
    }
    case "tarball": {
      const session = yield* requireSources();
      const confirmUnverified =
        options.nonInteractive !== true && options.yes !== true && interaction !== undefined
          ? (sha256: string) =>
              Effect.scoped(
                interaction.confirm({
                  message: `No --checksum supplied for this tarball recipe; downloaded SHA-256 is ${sha256}. Continue without checksum verification?`,
                  name: "checksum",
                  default: false,
                  mode: "interactive",
                }),
              )
          : undefined;
      const resolved = yield* resolveTarballRecipeSourceEffect({
        url: flags.url ?? "",
        sources: session,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...path,
        ...(flags.checksum === undefined ? {} : { checksum: flags.checksum }),
        ...(confirmUnverified === undefined ? {} : { confirmUnverified }),
        ...(onWarn === undefined ? {} : { onWarn }),
      });
      return yield* parse(resolved);
    }
    case "npm": {
      const session = yield* requireSources();
      const resolved = yield* tryPromiseSettled({
        try: (signal) =>
          resolveNpmRecipeSource({
            package: flags.package ?? "",
            sources: session,
            signal: combineSignal(options.signal, signal),
            ...path,
          }),
        catch: (cause) => cause,
      });
      return yield* parse(resolved);
    }
    case "registry": {
      const session = yield* requireSources();
      const resolved = yield* tryPromiseSettled({
        try: (signal) =>
          resolveRegistryRecipeSource({
            id: flags.id ?? "",
            sources: session,
            signal: combineSignal(options.signal, signal),
            ...path,
            ...(options.registryUrl === undefined ? {} : { registryUrl: options.registryUrl }),
            ...(options.registryClient === undefined ? {} : { registryClient: options.registryClient }),
            ...(onWarn === undefined ? {} : { onWarn }),
          }),
        catch: (cause) => cause,
      });
      return yield* parse(resolved);
    }
    case undefined: {
      const resolved = yield* resolveRecipeRef(recipeRef, {
        cwd: options.cwd,
        recipeTsConsent: options.recipeTsConsent,
      });
      return yield* parse(resolved);
    }
    default:
      return flags.source satisfies never;
  }
});
