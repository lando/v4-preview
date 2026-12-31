import { dirname, join } from "node:path";
import {
  AppIdReservedError,
  type LandofileParseError,
  type LandofileVersionConstraintError,
} from "@lando/sdk/errors";
import { containsExpressionOpener } from "@lando/sdk/expressions";
import { isLandofileOverride, isLandofileReset } from "@lando/sdk/landofile";
import type {
  AbsolutePath,
  AppPlan,
  AppRef,
  AppliedAppPlan,
  LandofileLayer,
  LandofileShape,
  LoadScopedLandofile,
} from "@lando/sdk/schema";
import { asciiAppSlug, isLandoGlobalNativeSlug, isLandoScratchSlug } from "@lando/sdk/schema";
import type { LandofileService, UserLandofileError } from "@lando/sdk/services";
import { type Context, Effect } from "effect";
import { type LandofileNameSource, folderAppName, landofileNameSource } from "./app-name.ts";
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

/**
 * The refusal for a name whose app id belongs to the global app or to scratch apps. `source` says
 * whether to change the Landofile's `name` or to add one.
 */
export const reservedAppNameError = (
  name: string,
  source: LandofileNameSource["kind"] = "landofile",
): AppIdReservedError | undefined => {
  const reserved = asciiAppSlug(name);
  let base: string;
  if (isLandoScratchSlug(reserved)) base = reserved.replace(/^(?:scratch-)+/u, "");
  else if (reserved === "global" || isLandoGlobalNativeSlug(reserved)) base = "";
  else return undefined;
  const suggested = /^[a-z]/u.test(base) ? base : `app-${base || reserved}`;
  return new AppIdReservedError({
    reserved,
    suggested,
    ...(source === "folder"
      ? {
          remediation: `Without a \`name:\` in the Landofile, the app is named after its folder, ${JSON.stringify(name)}. Set another name, e.g. name: ${suggested}.`,
        }
      : {}),
  });
};

/** The refusal for the name a Landofile loaded with, authored or taken from its folder. */
export const reservedLandofileNameError = (landofile: LoadScopedLandofile): AppIdReservedError | undefined =>
  reservedAppNameError(landofile.document.name, landofileNameSource(landofile).kind);

/**
 * The name an app root ends up with, read from its layers' text so it works on a
 * Landofile that does not validate. `replaced` stands in for the layers a write would change; an
 * `undefined` document is one that cannot be read. Includes cannot declare a name, and a root whose
 * layers set none is named after its folder. Returns nothing at a TypeScript or unreadable layer;
 * loading still refuses the name with a clear error.
 */
export const findStaticAppName = Effect.fnUntraced(function* (
  appRoot: string,
  replaced: ReadonlyMap<LandofileLayer, Readonly<Record<string, unknown>> | undefined> = new Map(),
) {
  let unnamed: { readonly layer: LandofileLayer; readonly file: string } = {
    layer: "canonical",
    file: join(appRoot, ".lando.yml"),
  };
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
    // A reset also removes the name of every lower layer.
    if (isLandofileReset(document.name)) {
      unnamed = { layer, file: yamlPath };
      break;
    }
    const name = isLandofileOverride(document.name) ? document.name.value : document.name;
    if (typeof name !== "string" || containsExpressionOpener(name)) return undefined;
    return { layer, file: yamlPath, name, source: "landofile" as const };
  }
  return { ...unnamed, name: yield* folderAppName(appRoot), source: "folder" as const };
});

export const findReservedAppName = Effect.fnUntraced(function* (
  appRoot: string,
  replaced: ReadonlyMap<LandofileLayer, Readonly<Record<string, unknown>> | undefined>,
) {
  const found = yield* findStaticAppName(appRoot, replaced);
  if (found === undefined) return undefined;
  const { name, ...origin } = found;
  const refusal = reservedAppNameError(name, origin.source);
  return refusal === undefined ? undefined : { ...origin, refusal };
});

export const assertUserAppIdNotReserved = (
  landofile: LoadScopedLandofile,
): Effect.Effect<void, AppIdReservedError> => {
  const error = reservedLandofileNameError(landofile);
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
      Effect.tap(({ landofile }) => assertUserAppIdNotReserved(landofile)),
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
      Effect.tap(assertName),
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
        landofile.document.name === scratchId ? Effect.void : assertUserAppIdNotReserved(landofile),
      ),
  };
};
