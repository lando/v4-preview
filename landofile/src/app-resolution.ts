import { dirname } from "node:path";
import {
  AppIdReservedError,
  type LandofileParseError,
  type LandofileVersionConstraintError,
} from "@lando/sdk/errors";
import { containsExpressionOpener } from "@lando/sdk/expressions";
import { isLandofileOverride } from "@lando/sdk/landofile";
import type {
  AbsolutePath,
  AppPlan,
  AppRef,
  AppliedAppPlan,
  LandofileLayer,
  LandofileShape,
  LoadScopedLandofile,
} from "@lando/sdk/schema";
import { isLandoGlobalNativeSlug, isLandoScratchSlug, normalizeAppSlug } from "@lando/sdk/schema";
import type { LandofileService, UserLandofileError } from "@lando/sdk/services";
import { type Context, Effect } from "effect";
import { type LandofileProvenance, provenanceOf } from "./provenance.ts";

export type { UserLandofileError };

import { compileLandofileFile } from "./file-compile.ts";
import {
  landofileLayerFormsPresent,
  landofileLayerPaths,
  presentLandofileLayers,
  representativeLandofileLayer,
} from "./layers.ts";
import { withDiscoveryCwd } from "./operation-discovery.ts";
import { parseLandofile } from "./parser.ts";
import type { LandofileRuntimeInputs } from "./ports.ts";
import { loadLandofileLayers } from "./service.ts";

export interface ResolvedAppTargetBase {
  /** Explicit selectors must never fall back to directory discovery during revalidation. */
  readonly source?: { readonly kind: "file"; readonly name: string } | { readonly kind: "inline" };
  readonly root: AbsolutePath;
  readonly app: AppRef;
  /**
   * Set when `plan` was planned against its provider's live capabilities for creation, which is
   * what activation trusts.
   */
  readonly capabilities?: "live";
}

/**
 * A target whose plan was planned from a Landofile this invocation can still read. Its
 * `events` and tooling are what lifecycle hooks run, so only this phase may run them.
 */
export interface DesiredAppTarget extends ResolvedAppTargetBase {
  /**
   * Never set. A desired target is the only arm without the discriminant, so callers ask
   * `target.phase === "applied"` and every other comparison is a type error: a target built
   * from a plan this invocation made is desired because it does not say otherwise.
   */
  readonly phase?: never;
  readonly plan: AppPlan;
  readonly landofile?: LoadScopedLandofile;
}

/**
 * A target whose plan is the record a provider kept of realizing the app. The record
 * describes topology for teardown; it never carries invocation-time event steps.
 */
export interface AppliedAppTarget extends ResolvedAppTargetBase {
  readonly phase: "applied";
  readonly plan: AppliedAppPlan;
  /** A Landofile loaded at this root that is not the source of `plan`, when the caller read one. */
  readonly landofile?: LoadScopedLandofile;
}

export type ResolvedAppTarget = DesiredAppTarget | AppliedAppTarget;

/** Plan provenance is independent of whether the target carries a Landofile. */
export const isDesiredTarget = (target: ResolvedAppTarget): target is DesiredAppTarget =>
  target.phase !== "applied";

/** An attached Landofile is a captured snapshot only when it supplied the desired plan. */
export const hasCapturedLandofile = (
  target: ResolvedAppTarget,
): target is DesiredAppTarget & { readonly landofile: LoadScopedLandofile } =>
  isDesiredTarget(target) && target.landofile !== undefined;

export const userAppRef = (plan: Pick<AppPlan, "id" | "root">): AppRef => ({
  kind: "user",
  id: plan.id,
  root: plan.root,
});

/**
 * The same target carrying a plan derived from it (a selection slice, a build-stamped copy),
 * keeping the phase and Landofile the caller resolved. Only a desired target has plans to
 * derive, so rewriting an applied record's plan makes the result desired.
 */
export const withTargetPlan = (target: ResolvedAppTarget, plan: AppPlan): DesiredAppTarget => {
  const { phase: _phase, ...base } = target;
  return { ...base, plan };
};

/** The refusal for a name whose app id belongs to the global app or to scratch apps. */
export const reservedAppNameError = (name: string): AppIdReservedError | undefined => {
  const reserved = normalizeAppSlug(name, "");
  if (isLandoScratchSlug(reserved)) {
    const base = reserved.replace(/^(?:scratch-)+/u, "");
    return new AppIdReservedError({ reserved, suggested: /^[a-z]/u.test(base) ? base : `app-${base}` });
  }
  return reserved === "global" || isLandoGlobalNativeSlug(reserved)
    ? new AppIdReservedError({ reserved })
    : undefined;
};

/**
 * The refusal for the name an app root ends up with, read from its layers' text so it works on a
 * Landofile that does not validate. `replaced` stands in for the layers a write would change; an
 * `undefined` document is one that cannot be read. Includes cannot declare a name. Returns nothing
 * at a TypeScript or unreadable layer; loading still refuses the name with a clear error.
 */
export const findReservedAppName = Effect.fnUntraced(function* (
  appRoot: string,
  replaced: ReadonlyMap<LandofileLayer, Readonly<Record<string, unknown>> | undefined>,
) {
  for (const { layer, yamlPath, typescriptPath } of landofileLayerPaths(appRoot).toReversed()) {
    const [yaml, typescript] = yield* landofileLayerFormsPresent({ yamlPath, typescriptPath });
    let document = replaced.get(layer);
    if (!replaced.has(layer)) {
      if (typescript) return undefined;
      if (!yaml) continue;
      document = yield* Effect.tryPromise(() => Bun.file(yamlPath).text()).pipe(
        Effect.flatMap((content) => parseLandofile({ file: yamlPath, cwd: appRoot, content })),
        Effect.orElseSucceed(() => undefined),
      );
    }
    if (document === undefined) return undefined;
    if (!Object.hasOwn(document, "name")) continue;
    const name = isLandofileOverride(document.name) ? document.name.value : document.name;
    if (typeof name !== "string" || containsExpressionOpener(name)) return undefined;
    const refusal = reservedAppNameError(name);
    return refusal === undefined ? undefined : { layer, file: yamlPath, refusal };
  }
  return undefined;
});

export const assertUserAppIdNotReserved = (
  landofile: Pick<LandofileShape, "name">,
): Effect.Effect<void, AppIdReservedError> => {
  const error = landofile.name === undefined ? undefined : reservedAppNameError(landofile.name);
  return error === undefined ? Effect.void : Effect.fail(error);
};

export const withResolvedCwd = <A, E, R>(
  root: string,
  use: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | LandofileParseError, R> => withDiscoveryCwd(root, use);

export interface UserAppResolutionOptions {
  readonly inputs?: LandofileRuntimeInputs;
  readonly assertVersionConstraint: (
    landofile: LandofileShape,
    provenance: LandofileProvenance | undefined,
    sourcePath?: string,
  ) => Effect.Effect<void, LandofileParseError | LandofileVersionConstraintError>;
}

export interface UserAppResolution {
  readonly loadUserLandofile: (
    landofileService: Context.Service.Shape<typeof LandofileService>,
  ) => Effect.Effect<LoadScopedLandofile, UserLandofileError>;
  readonly loadUserLandofileAt: (
    landofileService: Context.Service.Shape<typeof LandofileService>,
    root: string,
  ) => Effect.Effect<LoadScopedLandofile, UserLandofileError>;
  readonly loadUserLandofileFile: (
    filePath: string,
  ) => Effect.Effect<LoadScopedLandofile, UserLandofileError>;
  /** Loads the Landofile Lando rendered for scratch app `scratchId`, which carries that id as its name. */
  readonly loadScratchLandofileFile: (
    filePath: string,
    scratchId: string,
  ) => Effect.Effect<LoadScopedLandofile, UserLandofileError>;
}

export const makeUserAppResolution = (options: UserAppResolutionOptions): UserAppResolution => {
  const loadUserLandofile = (
    landofileService: Context.Service.Shape<typeof LandofileService>,
  ): Effect.Effect<LoadScopedLandofile, UserLandofileError> =>
    landofileService.discover.pipe(
      Effect.flatMap((landofile) => {
        return presentLandofileLayers(landofile.context.appRoot).pipe(
          Effect.map((layers) => ({ landofile, sourcePath: representativeLandofileLayer(layers)?.filePath })),
        );
      }),
      Effect.tap(({ landofile }) => assertUserAppIdNotReserved(landofile.document)),
      Effect.tap(({ landofile, sourcePath }) =>
        options.assertVersionConstraint(landofile.document, provenanceOf(landofile), sourcePath),
      ),
      Effect.map(({ landofile }) => landofile),
    );

  const loadFile = (
    filePath: string,
    assertName: typeof assertUserAppIdNotReserved,
  ): Effect.Effect<LoadScopedLandofile, UserLandofileError> => {
    const appRoot = dirname(filePath);
    return (
      landofileLayerPaths(appRoot).some(
        ({ yamlPath, typescriptPath }) => filePath === yamlPath || filePath === typescriptPath,
      )
        ? loadLandofileLayers(appRoot, filePath, options.inputs)
        : compileLandofileFile(filePath, undefined, options.inputs).pipe(
            Effect.map(({ landofile }) => landofile),
          )
    ).pipe(
      Effect.tap((landofile) => assertName(landofile.document)),
      Effect.tap((landofile) =>
        options.assertVersionConstraint(landofile.document, provenanceOf(landofile), filePath),
      ),
    );
  };

  return {
    loadUserLandofile,
    loadUserLandofileAt: (landofileService, root) =>
      withResolvedCwd(root, loadUserLandofile(landofileService)),
    loadUserLandofileFile: (filePath) => loadFile(filePath, assertUserAppIdNotReserved),
    loadScratchLandofileFile: (filePath, scratchId) =>
      loadFile(filePath, (landofile) =>
        landofile.name === scratchId ? Effect.void : assertUserAppIdNotReserved(landofile),
      ),
  };
};
