/** Verify a signed release and apply it through the shared installer. */
import { makeLandoPaths } from "@lando/paths";
import {
  type UpdateChannel,
  type UpdateManifestSchema as UpdateManifest,
  UpdateManifestPlatform,
} from "@lando/sdk/schema";
import { Downloader, type ProcessRunner, Telemetry } from "@lando/sdk/services";
import { recordUpdateOutcomeTelemetry, updateOutcomeFromError } from "@lando/telemetry/events";
import { scrubTelemetryValue } from "@lando/telemetry/redaction";
import { Effect, Option, Schema } from "effect";
import { withConfigRootResolution } from "../config/roots";
import { type ReplacementLocation, replaceExecutable } from "../install/replace-executable";
import { CORE_VERSION } from "../version";
import { type CoreUpdateFailureSchema, type UpdateError, UpdateNetworkError } from "./errors";
import {
  type UpdateManifestFetcher,
  compareVersions,
  decodeManifest,
  defaultFetchManifestBytes,
  enforceManifestFreshness,
  enforceMinimumVersion,
  enforceNoDowngrade,
  failureOutcomeFromError,
  fetchBytes,
  isPlaceholderBinary,
  parseJson,
  platform,
  recordUpdateManifestSuccess,
  resolveUpdateManifestUrl,
  updateChannelForVersion,
  updateManifestPlatform,
  updateManifestStatePath,
  writeUpdateFailureState,
} from "./manifest";
import type { PluginUpdatePlanRow, UpdateSelection } from "./plugin-plan";
import {
  type UpdateManifestSignatureVerifier,
  defaultVerifyManifestSignature,
  verifyManifestSignature,
  verifyUpdateBinary,
} from "./verify";

export interface UpdateOptions {
  readonly channel?: UpdateChannel;
  readonly dryRun?: boolean;
  readonly currentVersion?: string;
  readonly targetVersion?: string;
  readonly fetchManifestBytes?: UpdateManifestFetcher;
  readonly selfUpdate?: false | Partial<ReplacementLocation>;
  readonly verifyManifestSignature?: UpdateManifestSignatureVerifier;
  readonly updateStatePath?: string;
  readonly only?: Exclude<UpdateSelection, "all">;
  readonly runPluginUpdates?: PluginUpdateRunner;
  readonly runUpdate?: () => Effect.Effect<UpdateResult, UpdateError, never>;
}

export interface UpdateResult {
  readonly fromVersion?: string;
  readonly toVersion?: string;
  readonly coreFailure?: typeof CoreUpdateFailureSchema.Type;
  readonly updatedCore: boolean;
  readonly updatedPlugins: ReadonlyArray<string>;
  readonly pluginResults?: ReadonlyArray<PluginUpdatePlanRow>;
  readonly hasFailures?: boolean;
  readonly coreBlocked?: boolean;
  readonly coreUpdateAvailable?: boolean;
}

export interface PluginUpdateRunInput {
  readonly currentCoreVersion: string;
  readonly targetCoreVersion: string;
  readonly combined: boolean;
  readonly dryRun: boolean;
  readonly upgradePlugins?: boolean;
}

export interface PluginUpdateRunResult {
  readonly rows: ReadonlyArray<PluginUpdatePlanRow>;
  readonly updatedPlugins: ReadonlyArray<string>;
  readonly blockCore: boolean;
  readonly hasFailures: boolean;
}

export type PluginUpdateRunner = (
  input: PluginUpdateRunInput,
) => Effect.Effect<PluginUpdateRunResult, UpdateError>;

const replacementLocation = (overrides: Partial<ReplacementLocation> = {}): ReplacementLocation => {
  let paths: ReturnType<typeof makeLandoPaths> | undefined;
  const defaults = () => (paths ??= makeLandoPaths({}));
  return {
    recordFile: overrides.recordFile ?? defaults().installRecordFile,
    pluginsRoot: overrides.pluginsRoot ?? defaults().pluginsDir,
    platform: overrides.platform ?? process.platform,
    arch: overrides.arch ?? process.arch,
  };
};

export const rollbackUpdate = Effect.fn("Update.rollback")(function* (
  location: Partial<ReplacementLocation>,
  dryRun: boolean,
): Effect.fn.Return<UpdateResult, UpdateError, ProcessRunner> {
  const resolved = yield* withConfigRootResolution(() => replacementLocation(location));
  const outcome = yield* replaceExecutable(resolved, { kind: "rollback", dryRun });
  return {
    updatedCore: outcome.status === "updated" || outcome.status === "installed",
    updatedPlugins: [],
    ...(outcome.fromVersion === undefined ? {} : { fromVersion: outcome.fromVersion }),
    toVersion: outcome.version,
    coreUpdateAvailable: dryRun,
  };
});

interface DefaultUpdateSuccess {
  readonly manifest: UpdateManifest;
  readonly result: UpdateResult;
}

const defaultUpdate = Effect.fn("Update.defaultUpdate")(function* (
  options: RequiredUpdateOptions,
): Effect.fn.Return<DefaultUpdateSuccess, UpdateError, ProcessRunner> {
  const selfUpdate =
    options.selfUpdate === false || options.selfUpdate === undefined
      ? undefined
      : yield* withConfigRootResolution(() => replacementLocation(options.selfUpdate || {}));
  const manifestUrl = resolveUpdateManifestUrl(options.channel);
  const signatureUrl = `${manifestUrl}.sigstore.json`;
  const [manifestBytes, signatureBytes] = yield* Effect.all([
    fetchBytes(options.fetchManifestBytes, manifestUrl),
    fetchBytes(options.fetchManifestBytes, signatureUrl),
  ]);
  yield* verifyManifestSignature(options.verifyManifestSignature, {
    manifestUrl,
    manifestBytes,
    signatureUrl,
    signatureBytes,
  });
  const manifest = yield* parseJson(manifestBytes, manifestUrl).pipe(
    Effect.flatMap((json) => decodeManifest(json, manifestUrl)),
  );
  if (manifest.channel !== options.channel) {
    return yield* Effect.fail(
      new UpdateNetworkError({
        message: `Update manifest channel ${manifest.channel} does not match requested channel ${options.channel}.`,
        url: manifestUrl,
        remediation: `Retry \`lando update\`, or pass \`--channel=${manifest.channel}\` to use the channel this manifest is for.`,
      }),
    );
  }
  const manifestPlatform = updateManifestPlatform(selfUpdate);
  if (!Schema.is(UpdateManifestPlatform)(manifestPlatform)) {
    return yield* Effect.fail(
      new UpdateNetworkError({
        message: `Update manifest at ${manifestUrl} has no binary entry for ${manifestPlatform}.`,
        url: manifestUrl,
        remediation: `Use a channel that publishes a ${manifestPlatform} binary, or install that platform build manually.`,
      }),
    );
  }
  const binary = manifest.binaries[manifestPlatform];
  if (isPlaceholderBinary(binary)) {
    return yield* Effect.fail(
      new UpdateNetworkError({
        message: `Update manifest at ${manifestUrl} has a placeholder binary entry for ${manifestPlatform}.`,
        url: manifestUrl,
        remediation: `Wait for a published ${manifestPlatform} build on this channel, or install a release binary manually.`,
      }),
    );
  }
  yield* enforceMinimumVersion(manifest, options.currentVersion);
  yield* enforceNoDowngrade(manifest, options.currentVersion);
  yield* enforceManifestFreshness(manifest, options.updateStatePath, { persist: !options.dryRun });
  const hasNewCoreVersion = compareVersions(manifest.latest, options.currentVersion) > 0;
  const pluginExecution =
    options.runPluginUpdates === undefined
      ? undefined
      : yield* options.runPluginUpdates({
          currentCoreVersion: options.currentVersion,
          targetCoreVersion: manifest.latest,
          combined: hasNewCoreVersion,
          upgradePlugins: options.only !== "core",
          dryRun: options.dryRun,
        });
  const plan: UpdateResult = {
    updatedCore: false,
    updatedPlugins: pluginExecution?.updatedPlugins ?? [],
    coreUpdateAvailable: hasNewCoreVersion,
    fromVersion: options.currentVersion,
    toVersion: manifest.latest,
    ...(pluginExecution === undefined
      ? {}
      : {
          pluginResults: pluginExecution.rows,
          hasFailures: pluginExecution.hasFailures,
          coreBlocked: pluginExecution.blockCore,
        }),
  };
  return yield* Effect.gen(function* () {
    let result = plan;
    if (
      !options.dryRun &&
      options.only !== "plugins" &&
      selfUpdate !== undefined &&
      hasNewCoreVersion &&
      pluginExecution?.blockCore !== true
    ) {
      const binaryBytes = yield* fetchBytes(options.fetchManifestBytes, binary.url);
      yield* verifyUpdateBinary(binary, binaryBytes);
      const outcome = yield* replaceExecutable(selfUpdate, {
        kind: "update",
        version: manifest.latest,
        bytes: binaryBytes,
      }).pipe(
        Effect.tapError((error) =>
          writeUpdateFailureState({
            path: options.updateStatePath,
            channel: options.channel,
            category: failureOutcomeFromError(error),
            targetVersion: manifest.latest,
            platform: platform(),
          }),
        ),
      );
      result = {
        ...plan,
        updatedCore: outcome.status !== "unchanged",
        coreUpdateAvailable: false,
        fromVersion: outcome.fromVersion ?? options.currentVersion,
        toVersion: outcome.version,
      };
    }
    if (!options.dryRun) {
      yield* recordUpdateManifestSuccess(options.updateStatePath, manifest.channel, manifest.latest);
    }
    return { manifest, result };
  }).pipe(
    Effect.catch((error) => {
      if (pluginExecution === undefined) return Effect.fail(error);
      return Effect.succeed({
        manifest,
        result: {
          ...plan,
          hasFailures: true,
          coreFailure: {
            tag: error._tag,
            message: scrubTelemetryValue(error.message),
            remediation:
              "remediation" in error && typeof error.remediation === "string"
                ? scrubTelemetryValue(error.remediation)
                : "Resolve the core update failure and retry; completed plugin updates remain active.",
          },
        },
      });
    }),
  );
});

interface RequiredUpdateOptions {
  readonly channel: UpdateChannel;
  readonly currentVersion: string;
  readonly dryRun: boolean;
  readonly fetchManifestBytes: UpdateManifestFetcher;
  readonly selfUpdate: UpdateOptions["selfUpdate"];
  readonly updateStatePath: string;
  readonly verifyManifestSignature: UpdateManifestSignatureVerifier;
  readonly only?: Exclude<UpdateSelection, "all">;
  readonly runPluginUpdates?: PluginUpdateRunner;
}

const resolvedOptions = (options: UpdateOptions): RequiredUpdateOptions => ({
  currentVersion: options.currentVersion ?? CORE_VERSION,
  channel: options.channel ?? updateChannelForVersion(options.currentVersion ?? CORE_VERSION),
  dryRun: options.dryRun === true,
  fetchManifestBytes:
    options.fetchManifestBytes ??
    ((url, signal) => defaultFetchManifestBytes(url, undefined, undefined, signal)),
  selfUpdate: options.selfUpdate,
  updateStatePath: options.updateStatePath ?? updateManifestStatePath(),
  verifyManifestSignature: options.verifyManifestSignature ?? defaultVerifyManifestSignature,
  ...(options.only === undefined ? {} : { only: options.only }),
  ...(options.runPluginUpdates === undefined ? {} : { runPluginUpdates: options.runPluginUpdates }),
});

export const update = Effect.fn("Update.update")(function* (
  options: UpdateOptions = {},
): Effect.fn.Return<UpdateResult, UpdateError, Telemetry | ProcessRunner> {
  const telemetry = yield* Telemetry;
  const downloader = yield* Effect.serviceOption(Downloader);
  const requestContext = yield* Effect.context<never>();
  const required = yield* withConfigRootResolution(() =>
    resolvedOptions({
      ...options,
      fetchManifestBytes:
        options.fetchManifestBytes ??
        ((url, signal) =>
          defaultFetchManifestBytes(url, Option.getOrUndefined(downloader), requestContext, signal)),
    }),
  );
  let targetVersion = options.targetVersion ?? CORE_VERSION;
  const operation: Effect.Effect<UpdateResult, UpdateError, ProcessRunner> =
    options.runUpdate === undefined && options.only === "plugins" && required.runPluginUpdates !== undefined
      ? required
          .runPluginUpdates({
            currentCoreVersion: required.currentVersion,
            targetCoreVersion: required.currentVersion,
            combined: false,
            dryRun: required.dryRun,
          })
          .pipe(
            Effect.map(
              (execution): UpdateResult => ({
                updatedCore: false,
                updatedPlugins: execution.updatedPlugins,
                pluginResults: execution.rows,
                hasFailures: execution.hasFailures,
              }),
            ),
          )
      : options.runUpdate === undefined
        ? defaultUpdate(required).pipe(
            Effect.tap(({ manifest }) =>
              Effect.sync(() => {
                targetVersion = manifest.latest;
              }),
            ),
            Effect.map(({ result }) => result),
          )
        : options.runUpdate();

  return yield* operation.pipe(
    Effect.tap((result) =>
      recordUpdateOutcomeTelemetry(telemetry, {
        version: CORE_VERSION,
        targetVersion,
        channel: required.channel,
        platform: platform(),
        outcome:
          result.coreFailure !== undefined
            ? result.coreFailure.tag === "InstallOwnershipError"
              ? "permission_failure"
              : updateOutcomeFromError({ _tag: result.coreFailure.tag })
            : result.coreBlocked === true
              ? "permission_failure"
              : result.hasFailures === true
                ? updateOutcomeFromError(undefined)
                : "success",
      }),
    ),
    Effect.tapError((error) =>
      recordUpdateOutcomeTelemetry(telemetry, {
        version: CORE_VERSION,
        targetVersion,
        channel: required.channel,
        platform: platform(),
        outcome:
          error._tag === "InstallOwnershipError" ? "permission_failure" : updateOutcomeFromError(error),
      }),
    ),
  );
});
