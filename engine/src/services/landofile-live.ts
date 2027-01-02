import { gitFileStates } from "@lando/git/git-file-states";
import { NetworkTrust, resolveTrust } from "@lando/http-client/network-trust";
import {
  type ResolveLandofileIncludesOptions,
  type UpdateLandofileIncludesOptions,
  type VerifyLandofileIncludesOptions,
  resolveLandofileIncludes as resolveLandofileIncludesPackage,
  updateLandofileIncludes as updateLandofileIncludesPackage,
  verifyLandofileIncludes as verifyLandofileIncludesPackage,
} from "@lando/landofile/includes";
import type { LintLandofileOptions } from "@lando/landofile/lint";
import { lintLandofileSnapshot as lintLandofileSnapshotPackage } from "@lando/landofile/lint";
import type { LandofileRuntimeInputs } from "@lando/landofile/ports";
import * as LandofileServiceLayer from "@lando/landofile/service";
import {
  type LandofileFinalizeOverrides,
  acquireLandofileReplacement as acquireLandofileReplacementPackage,
  findDiscoveredLandofilePath,
  loadLandofileFile as loadLandofileFilePackage,
  loadLandofileLayers as loadLandofileLayersPackage,
  prepareLandofileReplacement as prepareLandofileReplacementPackage,
  validateLandofileReplacement as validateLandofileReplacementPackage,
} from "@lando/landofile/service";
import {
  type RenderLandofileTemplateOptions,
  buildTemplateEngineRegistry,
  renderLandofileTemplate as renderLandofileTemplatePackage,
} from "@lando/landofile/template-render";
import { AuthorizeProjectTypeScript } from "@lando/landofile/typescript-approval-content";
import { RedactionService } from "@lando/redaction/service";
import { mapFailureCause } from "@lando/sdk/command-result";
import {
  Downloader,
  LandofileService,
  Logger,
  PathsService,
  ProcessRunner,
  StateStore,
} from "@lando/sdk/services";
import { Cause, Context, Effect, Exit, Layer, Option, type Scope } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { landofileRuntimeInputs, landofileSourcePorts } from "../composition.ts";
import { captureCommandWarnings } from "./command-warnings.ts";
import { hostConfigReadPolicy } from "./config-observations.ts";
import { HostExecutionDefaults } from "./host-execution-context.ts";
import {
  ReplacementPolicyDiagnostics,
  hasReplacementDiagnostics,
  projectReplacementFailure,
} from "./landofile-replacement-diagnostics.ts";

const ReadOnlyLandofile = Context.Reference<boolean>("@lando/engine/ReadOnlyLandofile", {
  defaultValue: () => false,
});

export const withReadOnlyLandofile = <A, E, R>(
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, Exclude<R, Scope.Scope>> =>
  body.pipe(Effect.provideService(ReadOnlyLandofile, true), Effect.scoped);

export const scopedLandofileRuntimeInputs: Effect.Effect<LandofileRuntimeInputs> = Effect.gen(function* () {
  const inputs = landofileRuntimeInputs();
  const host = yield* HostExecutionDefaults;
  const paths = yield* Effect.serviceOption(PathsService);
  const stateStore = yield* Effect.serviceOption(StateStore);
  const client = yield* Effect.serviceOption(HttpClient.HttpClient);
  const downloader = yield* Effect.serviceOption(Downloader);
  const processRunner = yield* Effect.serviceOption(ProcessRunner);
  const redaction = yield* Effect.serviceOption(RedactionService);
  const readPolicy = yield* hostConfigReadPolicy;
  const requestContext = yield* Effect.context<never>();
  const injectedTrust = Context.get(requestContext, NetworkTrust);
  const trustEnv = readPolicy?.env ?? host?.env ?? { ...process.env };
  const resolveNetworkTrust = () => Effect.runPromise(resolveTrust(requestContext, injectedTrust, trustEnv));
  const runtime = {
    requestContext,
    ...(Option.isSome(processRunner) ? { processRunner: processRunner.value } : {}),
    ...(Option.isSome(redaction)
      ? {
          registerSecrets: (values: ReadonlyArray<string>) =>
            Effect.runPromise(redaction.value.registerValues(values)),
        }
      : {}),
    ...(readPolicy === undefined ? {} : { readPolicy }),
    resolveNetworkTrust,
  };
  return {
    ...inputs,
    templates: {
      ...inputs.templates,
      context: {
        ...(inputs.templates.context ?? { bootstrapLevel: "app", scope: "landofile" }),
        env: Object.fromEntries(
          Object.entries(host?.env ?? inputs.templates.context?.env ?? process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
      },
    },
    readOnly: yield* ReadOnlyLandofile,
    ...(Option.isNone(stateStore) ? {} : { stateStore: stateStore.value }),
    ports: {
      ...inputs.ports,
      ...landofileSourcePorts(Option.getOrUndefined(client), Option.getOrUndefined(downloader), runtime),
      ...(Option.isSome(processRunner) ? { gitFileStates: gitFileStates(processRunner.value) } : {}),
      ...(Option.isNone(paths)
        ? {}
        : {
            resolveUserIncludesDir: () => paths.value.userIncludesDir,
            resolveUserCacheRoot: () => paths.value.roots.userCacheRoot,
          }),
    },
  };
});

export const makeBundledTemplateEngineRegistry = (inputs: LandofileRuntimeInputs) =>
  buildTemplateEngineRegistry(inputs.templates.modules);

export const renderLandofileTemplate = (options: RenderLandofileTemplateOptions) =>
  renderLandofileTemplatePackage({
    ...options,
    registry: options.registry ?? makeBundledTemplateEngineRegistry(landofileRuntimeInputs()),
  });

export const lintLandofileSnapshot = (options: LintLandofileOptions = {}) =>
  Effect.flatMap(scopedLandofileRuntimeInputs, (inputs) =>
    lintLandofileSnapshotPackage({ ...options, templates: options.templates ?? inputs.templates }, inputs),
  );

export const resolveLandofileIncludes = (options: ResolveLandofileIncludesOptions) =>
  Effect.flatMap(
    options.stateStore === undefined ? StateStore : Effect.succeed(options.stateStore),
    (stateStore) =>
      Effect.flatMap(scopedLandofileRuntimeInputs, (inputs) =>
        resolveLandofileIncludesPackage({
          ...options,
          ports: options.ports ?? inputs.ports,
          stateStore,
        }),
      ),
  );

export const updateLandofileIncludes = (options: UpdateLandofileIncludesOptions) =>
  Effect.flatMap(
    options.stateStore === undefined ? StateStore : Effect.succeed(options.stateStore),
    (stateStore) =>
      Effect.flatMap(scopedLandofileRuntimeInputs, (inputs) =>
        updateLandofileIncludesPackage({
          ...options,
          ports: options.ports ?? inputs.ports,
          stateStore,
        }),
      ),
  );

export const verifyLandofileIncludes = (options: VerifyLandofileIncludesOptions) =>
  Effect.flatMap(
    options.stateStore === undefined ? StateStore : Effect.succeed(options.stateStore),
    (stateStore) =>
      Effect.flatMap(scopedLandofileRuntimeInputs, (inputs) =>
        verifyLandofileIncludesPackage({
          ...options,
          ports: options.ports ?? inputs.ports,
          stateStore,
        }),
      ),
  );

export { findDiscoveredLandofilePath };

export const validateLandofileReplacement = Effect.fnUntraced(function* (
  replacement: Parameters<typeof validateLandofileReplacementPackage>[0],
  overrides?: LandofileFinalizeOverrides,
) {
  const inputs = yield* scopedLandofileRuntimeInputs;
  const diagnostics = yield* ReplacementPolicyDiagnostics;
  const validate = validateLandofileReplacementPackage(replacement, { ...inputs, overrides });
  if (diagnostics === undefined) return yield* validate;
  return yield* validate.pipe(
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const { comparisonText, path } = diagnostics;
        const baseline =
          cause.reasons.every(Cause.isFailReason) &&
          cause.reasons.some(({ error }) => hasReplacementDiagnostics(error))
            ? comparisonText()
            : undefined;
        // This diagnostic replay may read the saved document, but may not run author or plugin code.
        const comparison =
          baseline !== undefined
            ? yield* captureCommandWarnings(
                Effect.exit(
                  validateLandofileReplacementPackage(
                    { ...replacement, content: baseline },
                    {
                      ...inputs,
                      overrides,
                      readOnly: true,
                      templates: { ...inputs.templates, modules: [] },
                    },
                  ).pipe(
                    Effect.provideService(AuthorizeProjectTypeScript, undefined),
                    Effect.updateContext((context: Context.Context<never>) => Context.omit(Logger)(context)),
                  ),
                ),
              )
            : undefined;
        const failures =
          comparison !== undefined &&
          Exit.isFailure(comparison.value) &&
          comparison.value.cause.reasons.every(Cause.isFailReason)
            ? comparison.value.cause.reasons.map(({ error }) => error).filter(hasReplacementDiagnostics)
            : [];
        const { appRoot, targetFile } = replacement;
        return yield* Effect.failCause(
          mapFailureCause(cause, (error) =>
            projectReplacementFailure(error, { appRoot, targetFile, path }, failures),
          ),
        );
      }),
    ),
  );
});

export const acquireLandofileReplacement = (
  replacement: Parameters<typeof acquireLandofileReplacementPackage>[0],
  overrides?: LandofileFinalizeOverrides,
) =>
  Effect.flatMap(scopedLandofileRuntimeInputs, (inputs) =>
    inputs.readOnly
      ? prepareLandofileReplacementPackage(replacement, { ...inputs, overrides })
      : acquireLandofileReplacementPackage(replacement, { ...inputs, overrides }),
  );

export const loadLandofileFile = (
  filePath: string,
  context?: Parameters<typeof loadLandofileFilePackage>[1],
) =>
  Effect.flatMap(StateStore, (stateStore) =>
    Effect.flatMap(scopedLandofileRuntimeInputs, (inputs) =>
      loadLandofileFilePackage(filePath, context, {
        ...inputs,
        stateStore,
      }),
    ),
  );

export const loadLandofileLayers = (
  appRoot: string,
  canonicalPath: string,
  overrides?: LandofileFinalizeOverrides,
) =>
  Effect.flatMap(StateStore, (stateStore) =>
    Effect.flatMap(scopedLandofileRuntimeInputs, (inputs) =>
      loadLandofileLayersPackage(appRoot, canonicalPath, {
        ...inputs,
        stateStore,
        overrides,
      }),
    ),
  );

export const layer = (inputs: LandofileRuntimeInputs): Layer.Layer<LandofileService, never, StateStore> =>
  LandofileServiceLayer.layer(inputs);

/** Retains runtime services while resolving source ports in each discover caller's context. */
export const layerDefault = Layer.effect(
  LandofileService,
  Effect.gen(function* () {
    const runtime = yield* Effect.context<StateStore>();
    return LandofileService.of({
      discover: Effect.gen(function* () {
        const caller = yield* Effect.context<never>();
        return yield* Effect.flatMap(scopedLandofileRuntimeInputs, (inputs) =>
          Effect.flatMap(LandofileService, (service) => service.discover).pipe(
            Effect.provide(LandofileServiceLayer.layer(inputs)),
          ),
        ).pipe(Effect.provide(Context.merge(runtime, caller)));
      }),
    });
  }),
);
