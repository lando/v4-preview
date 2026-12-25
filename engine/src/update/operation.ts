/** Update orchestration, launch probing, and platform apply flows. */
import { mkdtemp, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";

import { causeMessage } from "@lando/sdk/errors";
import type { UpdateChannel, UpdateManifestSchema as UpdateManifest } from "@lando/sdk/schema";
import { Downloader, ProcessRunner, Telemetry } from "@lando/sdk/services";
import { recordUpdateOutcomeTelemetry, updateOutcomeFromError } from "@lando/telemetry/events";
import { scrubTelemetryValue } from "@lando/telemetry/redaction";
import { Effect, Option } from "effect";
import { withConfigRootResolution } from "../config/roots";
import {
  clearPendingInstallCandidate,
  recordPendingInstallCandidate,
  refreshInstallRecord,
  resolveOwnedExecutable,
} from "../install/owned-executable.ts";
import { CORE_VERSION } from "../version";
import { binarySwapFileSystem, swapBinary } from "./binary-swap.ts";
import type { CoreReplacementPrecondition } from "./compatibility.ts";
import {
  type CoreUpdateFailureSchema,
  type UpdateError,
  UpdateLaunchProbeError,
  UpdateNetworkError,
  UpdatePermissionError,
} from "./errors.ts";
import type { UpdateHandoff } from "./handoff.ts";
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
  updatePlatformId,
  writeUpdateFailureState,
} from "./manifest.ts";
import type { PluginUpdatePlanRow, UpdateSelection } from "./plugin-plan.ts";
import {
  type ResolvedSelfUpdateOptions,
  type UpdateSelfUpdateOptions,
  cleanupUpdateTempDir,
  isPermissionCause,
  posixPermissionRemediation,
  reexecUserArgv,
  resolveSelfUpdateOptions,
  stringEnv,
  writeDownloadedBinary,
} from "./self-update.ts";
import {
  type UpdateChecksumSignatureVerifier,
  type UpdateManifestSignatureVerifier,
  artifactNameFromUrl,
  checksumCertificateUrlFor,
  defaultVerifyChecksumSignature,
  defaultVerifyManifestSignature,
  verifyBinaryChecksum,
  verifyChecksumSignature,
  verifyManifestSignature,
} from "./verify.ts";
import {
  type UpdateWindowsReplacementInput,
  windowsManualFallback,
  windowsPermissionRemediation,
} from "./windows.ts";

export interface UpdateOptions {
  readonly channel?: UpdateChannel;
  readonly dryRun?: boolean;
  readonly currentVersion?: string;
  readonly targetVersion?: string;
  readonly fetchManifestBytes?: UpdateManifestFetcher;
  readonly selfUpdate?: false | UpdateSelfUpdateOptions;
  readonly verifyManifestSignature?: UpdateManifestSignatureVerifier;
  readonly verifyChecksumSignature?: UpdateChecksumSignatureVerifier;
  readonly updateStatePath?: string;
  readonly only?: Exclude<UpdateSelection, "all">;
  readonly runPluginUpdates?: PluginUpdateRunner;
  readonly handoff?: UpdateHandoff;
  readonly runUpdate?: () => Effect.Effect<UpdateResult, UpdateError, never>;
}

export interface UpdateResult {
  readonly coreReplacementPending?: boolean;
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
  readonly coreReplacementPrecondition?: CoreReplacementPrecondition;
  readonly rows: ReadonlyArray<PluginUpdatePlanRow>;
  readonly updatedPlugins: ReadonlyArray<string>;
  readonly blockCore: boolean;
  readonly hasFailures: boolean;
  readonly guardCoreReplacement?: <A, E, R>(
    body: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | UpdateError, R>;
}

export type PluginUpdateRunner = (
  input: PluginUpdateRunInput,
) => Effect.Effect<PluginUpdateRunResult, UpdateError>;

const probeCommandSummary = (path: string): string => `${scrubTelemetryValue(path)} --version`;

const probeOutputSummary = (input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly cause?: unknown;
}): string => {
  const parts: string[] = [];
  const stdout = input.stdout?.trim();
  if (stdout !== undefined && stdout.length > 0) parts.push(`stdout: ${stdout}`);
  const stderr = input.stderr?.trim();
  if (stderr !== undefined && stderr.length > 0) parts.push(`stderr: ${stderr}`);
  if (input.cause !== undefined) {
    const cause = causeMessage(input.cause);
    if (cause.length > 0) parts.push(`cause: ${cause}`);
  }
  return scrubTelemetryValue(parts.join("\n")).slice(0, 500);
};

const launchProbeError = ({
  attemptedVersion,
  cause,
  exitCode,
  path,
  platformId,
  stderr,
  stdout,
}: {
  readonly path: string;
  readonly platformId: string;
  readonly attemptedVersion: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode: number;
  readonly cause?: unknown;
}): UpdateLaunchProbeError => {
  const outputInput: { stdout?: string; stderr?: string; cause?: unknown } = {};
  if (stdout !== undefined) outputInput.stdout = stdout;
  if (stderr !== undefined) outputInput.stderr = stderr;
  if (cause !== undefined) outputInput.cause = cause;
  return new UpdateLaunchProbeError({
    message: `Downloaded Lando ${attemptedVersion} failed its launch probe on ${platformId}.`,
    platform: platformId,
    attemptedVersion,
    probeCommand: probeCommandSummary(path),
    outputSummary: probeOutputSummary(outputInput),
    exitCode,
    remediation:
      "Inspect the launch-probe outputSummary and exitCode; restore the previous binary if it is still recoverable beside the install path, then retry `lando update` or install a known-good release manually.",
    cause,
  });
};

const withRollbackFailure = (error: UpdateLaunchProbeError, cause: unknown): UpdateLaunchProbeError =>
  new UpdateLaunchProbeError({
    message: error.message,
    platform: error.platform,
    attemptedVersion: error.attemptedVersion,
    probeCommand: error.probeCommand,
    outputSummary: error.outputSummary,
    exitCode: error.exitCode,
    rollbackFailure: scrubTelemetryValue(causeMessage(cause)),
    remediation: error.remediation,
    cause: error.cause,
  });

const runLaunchProbe = Effect.fn("Update.runLaunchProbe")(function* (
  path: string,
  attemptedVersion: string,
  platformId: string,
): Effect.fn.Return<void, UpdateLaunchProbeError, ProcessRunner> {
  const processRunner = yield* ProcessRunner;
  const result = yield* processRunner
    .run({ cmd: path, args: ["--version"], timeoutMs: 15_000 })
    .pipe(
      mapFailures((cause) => launchProbeError({ path, attemptedVersion, platformId, exitCode: -1, cause })),
    );
  if (result.exitCode === 0) return;
  return yield* Effect.fail(
    launchProbeError({
      path,
      platformId,
      attemptedVersion,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
    }),
  );
});

const applyPosixSelfUpdate = ({
  attemptedVersion,
  binaryBytes,
  executablePath,
  selfUpdate,
  guardCoreReplacement = (body) => body,
}: {
  readonly attemptedVersion: string;
  readonly binaryBytes: Uint8Array;
  readonly executablePath: string;
  readonly selfUpdate: ResolvedSelfUpdateOptions;
  readonly guardCoreReplacement?: PluginUpdateRunResult["guardCoreReplacement"];
}): Effect.Effect<void, UpdateError, ProcessRunner> =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => mkdtemp(join(dirname(executablePath), ".lando-update-")),
      catch: (cause) =>
        new UpdatePermissionError({
          message: `Failed to create update temp directory next to ${executablePath}.`,
          path: executablePath,
          remediation: posixPermissionRemediation(executablePath),
          cause,
        }),
    }),
    (tempDir) =>
      Effect.gen(function* () {
        const tempBinaryPath = join(tempDir, basename(executablePath));
        const backupPath = `${executablePath}.bak`;
        const platformId = updatePlatformId(selfUpdate);
        yield* writeDownloadedBinary(tempBinaryPath, binaryBytes, executablePath);
        yield* runLaunchProbe(tempBinaryPath, attemptedVersion, platformId);
        yield* guardCoreReplacement(
          Effect.gen(function* () {
            const owned = yield* resolveOwnedExecutable({
              recordFile: selfUpdate.installRecordFile,
              platform: selfUpdate.platform,
              destination: executablePath,
            });
            // Record the candidate before publication (#2090): dying after
            // the swap but before the refresh then still leaves a binary
            // the record owns, instead of a stale digest every later update
            // or uninstall refuses.
            const candidate = {
              sha256: sha256Hex(binaryBytes),
              size: binaryBytes.byteLength,
              releaseVersion: attemptedVersion,
            };
            const pending = {
              recordFile: selfUpdate.installRecordFile,
              destination: executablePath,
              candidate,
            };
            yield* recordPendingInstallCandidate(pending);
            yield* swapBinary(
              { executablePath, stagedBinaryPath: tempBinaryPath, backupPath },
              Effect.gen(function* () {
                yield* runLaunchProbe(executablePath, attemptedVersion, platformId);
                const installedBytes = yield* Effect.tryPromise({
                  try: () => readFile(executablePath),
                  catch: (cause) =>
                    new UpdatePermissionError({
                      message: `Failed to read updated Lando binary at ${executablePath}.`,
                      path: executablePath,
                      remediation: posixPermissionRemediation(executablePath),
                      cause,
                    }),
                });
                yield* refreshInstallRecord({
                  recordFile: selfUpdate.installRecordFile,
                  record: owned.record,
                  sha256: sha256Hex(installedBytes),
                  size: installedBytes.byteLength,
                  releaseVersion: attemptedVersion,
                });
              }),
              {
                fs: { ...binarySwapFileSystem, rename: selfUpdate.rename },
                error: (message, cause) =>
                  new UpdatePermissionError({
                    message,
                    path: executablePath,
                    remediation: posixPermissionRemediation(executablePath),
                    cause,
                  }),
                rollbackError: (error, cause) =>
                  error instanceof UpdateLaunchProbeError && !isPermissionCause(cause)
                    ? withRollbackFailure(error, cause)
                    : new UpdatePermissionError({
                        message: `Failed to restore backup ${backupPath} to ${executablePath}.`,
                        path: executablePath,
                        remediation: `The previous Lando binary is kept at ${backupPath}; move it back over ${executablePath} to restore it. ${posixPermissionRemediation(executablePath)}`,
                        cause,
                      }),
              },
            ).pipe(
              // A failed replacement restored the previous binary (or never
              // published), so the candidate no longer needs recording.
              // Best-effort: retaining it is safe, and clearing must never
              // mask the replacement failure.
              Effect.tapError(() =>
                clearPendingInstallCandidate(pending).pipe(Effect.catch(() => Effect.void)),
              ),
            );
          }),
        );
        // The candidate has been renamed into place, so the temp dir is empty. Remove
        // it now because a successful execve replaces the process before the finalizer runs.
        yield* cleanupUpdateTempDir(tempDir);
        const execArgv = [executablePath, ...reexecUserArgv(selfUpdate.argv)];
        yield* selfUpdate
          .execve({ path: executablePath, argv: execArgv, env: stringEnv(selfUpdate.env) })
          .pipe(
            mapFailures(
              (cause) =>
                new UpdatePermissionError({
                  message: `Failed to exec updated Lando binary at ${executablePath}; the new binary remains installed.`,
                  path: executablePath,
                  remediation: `Run Lando again to use the installed update. The backup at ${backupPath} is retained; do not restore it without checking active plugin compatibility.`,
                  cause,
                }),
            ),
          );
      }),
    cleanupUpdateTempDir,
  );

const applyWindowsSelfUpdate = Effect.fn("Update.applyWindowsSelfUpdate")(function* ({
  attemptedVersion,
  binaryBytes,
  executablePath,
  selfUpdate,
  guardCoreReplacement = (body) => body,
  precondition,
  completedResult,
}: {
  readonly attemptedVersion: string;
  readonly binaryBytes: Uint8Array;
  readonly executablePath: string;
  readonly selfUpdate: ResolvedSelfUpdateOptions;
  readonly guardCoreReplacement?: PluginUpdateRunResult["guardCoreReplacement"];
  readonly precondition?: CoreReplacementPrecondition | undefined;
  readonly completedResult?: UpdateResult | undefined;
}): Effect.fn.Return<void, UpdateError, ProcessRunner> {
  const tempDir = yield* Effect.tryPromise({
    try: () => mkdtemp(join(dirname(executablePath), ".lando-update-")),
    catch: (cause) =>
      new UpdatePermissionError({
        message: `Failed to create update temp directory next to ${executablePath}.`,
        path: executablePath,
        remediation: windowsPermissionRemediation(executablePath),
        cause,
      }),
  });
  const stagedBinaryPath = join(tempDir, basename(executablePath));
  const backupPath = `${executablePath}.bak`;
  const manualFallback = windowsManualFallback({ executablePath, stagedBinaryPath, backupPath });
  const replacementInput: UpdateWindowsReplacementInput = {
    executablePath,
    installRecordFile: selfUpdate.installRecordFile,
    stagedBinaryPath,
    backupPath,
    attemptedVersion,
    manualFallback,
    ...(precondition === undefined ? {} : { precondition }),
    ...(completedResult === undefined ? {} : { completedResult }),
  };

  // The staged binary is deleted with the temp dir on write/probe failure, so
  // those remediations must not name it; only a scheduling failure keeps it
  // for the manual fallback below (#2096).
  yield* writeDownloadedBinary(
    stagedBinaryPath,
    binaryBytes,
    executablePath,
    "Close every running Lando process, then rerun `lando update`. If Windows requires elevation, run it from PowerShell as Administrator; Lando will not request UAC automatically.",
  ).pipe(Effect.tapError(() => cleanupUpdateTempDir(tempDir)));
  yield* runLaunchProbe(stagedBinaryPath, attemptedVersion, updatePlatformId(selfUpdate)).pipe(
    Effect.tapError(() => cleanupUpdateTempDir(tempDir)),
  );
  // Keep the staging dir only when scheduling itself was attempted and
  // failed, so the manual fallback names a real file; a guard failure before
  // that cleans up like write/probe failures (#2096).
  let schedulingAttempted = false;
  yield* guardCoreReplacement(
    Effect.gen(function* () {
      // Record the candidate before scheduling the deferred swap (#2090),
      // so the helper, an interruption, and the manual fallback below all
      // publish a binary the record already owns. It is deliberately not
      // cleared when scheduling fails: the manual fallback moves the same
      // staged candidate into place by hand.
      yield* recordPendingInstallCandidate({
        recordFile: selfUpdate.installRecordFile,
        destination: executablePath,
        candidate: {
          sha256: sha256Hex(binaryBytes),
          size: binaryBytes.byteLength,
          releaseVersion: attemptedVersion,
        },
      });
      yield* Effect.suspend(() => {
        schedulingAttempted = true;
        return selfUpdate.replaceWindows(replacementInput);
      }).pipe(
        mapFailures(
          (cause) =>
            new UpdatePermissionError({
              message: `Failed to schedule Windows Lando replacement for ${executablePath}.`,
              path: executablePath,
              remediation: manualFallback,
              cause,
            }),
        ),
      );
    }),
  ).pipe(Effect.tapError(() => (schedulingAttempted ? Effect.void : cleanupUpdateTempDir(tempDir))));
});

const applySelfUpdate = ({
  attemptedVersion,
  binaryBytes,
  executablePath,
  selfUpdate,
  guardCoreReplacement,
  precondition,
  completedResult,
}: {
  readonly attemptedVersion: string;
  readonly binaryBytes: Uint8Array;
  readonly executablePath: string;
  readonly selfUpdate: ResolvedSelfUpdateOptions;
  readonly guardCoreReplacement?: PluginUpdateRunResult["guardCoreReplacement"];
  readonly precondition?: CoreReplacementPrecondition | undefined;
  readonly completedResult?: UpdateResult | undefined;
}): Effect.Effect<void, UpdateError, ProcessRunner> =>
  selfUpdate.platform === "win32"
    ? applyWindowsSelfUpdate({
        precondition,
        completedResult,
        attemptedVersion,
        binaryBytes,
        executablePath,
        selfUpdate,
        guardCoreReplacement,
      })
    : applyPosixSelfUpdate({
        attemptedVersion,
        binaryBytes,
        executablePath,
        selfUpdate,
        guardCoreReplacement,
      });

interface DefaultUpdateSuccess {
  readonly manifest: UpdateManifest;
  readonly result: UpdateResult;
}

const defaultUpdate = Effect.fn("Update.defaultUpdate")(function* (
  options: RequiredUpdateOptions,
): Effect.fn.Return<DefaultUpdateSuccess, UpdateError, ProcessRunner> {
  let selfUpdate = yield* withConfigRootResolution(() => resolveSelfUpdateOptions(options.selfUpdate));
  const manifestUrl = resolveUpdateManifestUrl(options.channel);
  const signatureUrl = `${manifestUrl}.sig`;
  const certificateUrl = `${manifestUrl}.crt`;
  const [manifestBytes, signatureBytes, certificateBytes] = yield* Effect.all([
    fetchBytes(options.fetchManifestBytes, manifestUrl),
    fetchBytes(options.fetchManifestBytes, signatureUrl),
    fetchBytes(options.fetchManifestBytes, certificateUrl),
  ]);
  yield* verifyManifestSignature(options.verifyManifestSignature, {
    manifestUrl,
    manifestBytes,
    signatureUrl,
    signatureBytes,
    certificateUrl,
    certificateBytes,
  });
  const manifest = yield* parseJson(manifestBytes, manifestUrl).pipe(
    Effect.flatMap((json) => decodeManifest(json, manifestUrl)),
  );
  if (manifest.channel !== options.channel) {
    return yield* Effect.fail(
      new UpdateNetworkError({
        message: `Update manifest channel ${manifest.channel} does not match requested channel ${options.channel}.`,
        url: manifestUrl,
        remediation: `Pass --channel=${manifest.channel} or point LANDO_UPDATE_MANIFEST_URL at a manifest for ${options.channel}.`,
      }),
    );
  }
  const manifestPlatform = updateManifestPlatform(selfUpdate);
  const binary = manifest.binaries[manifestPlatform];
  if (binary === undefined) {
    return yield* Effect.fail(
      new UpdateNetworkError({
        message: `Update manifest at ${manifestUrl} has no binary entry for ${manifestPlatform}.`,
        url: manifestUrl,
        remediation: `Use a channel that publishes a ${manifestPlatform} binary, or install that platform build manually.`,
      }),
    );
  }
  if (isPlaceholderBinary(binary)) {
    return yield* Effect.fail(
      new UpdateNetworkError({
        message: `Update manifest at ${manifestUrl} has a placeholder binary entry for ${manifestPlatform}.`,
        url: manifestUrl,
        remediation: `Wait for a published ${manifestPlatform} build on this channel, or install a release binary manually.`,
      }),
    );
  }
  const binaryUrl = binary.url;
  const checksumsUrl = manifest.checksums.url;
  const checksumSignatureUrl = manifest.checksums.signature;
  const checksumCertificateUrl = checksumCertificateUrlFor(checksumSignatureUrl);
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
  const pendingResult: UpdateResult = {
    updatedCore: !options.dryRun && hasNewCoreVersion && pluginExecution?.blockCore !== true,
    updatedPlugins: pluginExecution?.updatedPlugins ?? [],
    coreUpdateAvailable: hasNewCoreVersion,
    ...(pluginExecution === undefined
      ? {}
      : {
          pluginResults: pluginExecution.rows,
          hasFailures: pluginExecution.hasFailures,
          coreBlocked: pluginExecution.blockCore,
        }),
  };
  let handoffToken: string | undefined;
  return yield* Effect.gen(function* () {
    if (
      !options.dryRun &&
      options.only !== "plugins" &&
      selfUpdate !== undefined &&
      selfUpdate.platform !== "win32" &&
      hasNewCoreVersion &&
      pluginExecution?.blockCore !== true &&
      options.handoff !== undefined
    ) {
      const token = yield* options.handoff.save(pendingResult);
      handoffToken = token;
      selfUpdate = {
        ...selfUpdate,
        env: { ...selfUpdate.env, LANDO_UPDATE_HANDOFF_TOKEN: token },
      };
    }
    if (
      !options.dryRun &&
      options.only !== "plugins" &&
      selfUpdate !== undefined &&
      hasNewCoreVersion &&
      pluginExecution?.blockCore !== true
    ) {
      const owned = yield* resolveOwnedExecutable({
        recordFile: selfUpdate.installRecordFile,
        platform: selfUpdate.platform,
      });
      const [binaryBytes, checksumsBytes, checksumSignatureBytes, checksumCertificateBytes] =
        yield* Effect.all([
          fetchBytes(options.fetchManifestBytes, binaryUrl),
          fetchBytes(options.fetchManifestBytes, checksumsUrl),
          fetchBytes(options.fetchManifestBytes, checksumSignatureUrl),
          fetchBytes(options.fetchManifestBytes, checksumCertificateUrl),
        ]);
      yield* verifyChecksumSignature(options.verifyChecksumSignature, {
        checksumsUrl,
        checksumsBytes,
        signatureUrl: checksumSignatureUrl,
        signatureBytes: checksumSignatureBytes,
        certificateUrl: checksumCertificateUrl,
        certificateBytes: checksumCertificateBytes,
      });
      yield* verifyBinaryChecksum({
        artifact: artifactNameFromUrl(binaryUrl),
        binaryBytes,
        checksumsBytes,
        manifestSha256: binary.sha256,
      });
      yield* applySelfUpdate({
        attemptedVersion: manifest.latest,
        binaryBytes,
        executablePath: owned.path,
        selfUpdate,
        guardCoreReplacement: pluginExecution?.guardCoreReplacement,
        precondition: pluginExecution?.coreReplacementPrecondition,
        completedResult: pendingResult,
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
    }
    if (!options.dryRun) {
      yield* recordUpdateManifestSuccess(options.updateStatePath, manifest.channel, manifest.latest);
    }
    return {
      manifest,
      result:
        selfUpdate?.platform === "win32" && pendingResult.updatedCore
          ? { ...pendingResult, updatedCore: false, coreReplacementPending: true }
          : pendingResult,
    };
  }).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        if (handoffToken !== undefined && options.handoff !== undefined) {
          yield* options.handoff.consume(handoffToken).pipe(Effect.catch(() => Effect.void));
        }
        if (pluginExecution === undefined) return yield* Effect.fail(error);
        return {
          manifest,
          result: {
            ...pendingResult,
            updatedCore: false,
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
        };
      }),
    ),
  );
});

interface RequiredUpdateOptions {
  readonly channel: UpdateChannel;
  readonly currentVersion: string;
  readonly dryRun: boolean;
  readonly fetchManifestBytes: UpdateManifestFetcher;
  readonly selfUpdate: false | UpdateSelfUpdateOptions | undefined;
  readonly updateStatePath: string;
  readonly verifyChecksumSignature: UpdateChecksumSignatureVerifier;
  readonly verifyManifestSignature: UpdateManifestSignatureVerifier;
  readonly only?: Exclude<UpdateSelection, "all">;
  readonly runPluginUpdates?: PluginUpdateRunner;
  readonly handoff?: UpdateHandoff;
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
  verifyChecksumSignature: options.verifyChecksumSignature ?? defaultVerifyChecksumSignature,
  verifyManifestSignature: options.verifyManifestSignature ?? defaultVerifyManifestSignature,
  ...(options.only === undefined ? {} : { only: options.only }),
  ...(options.runPluginUpdates === undefined ? {} : { runPluginUpdates: options.runPluginUpdates }),
  ...(options.handoff === undefined ? {} : { handoff: options.handoff }),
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
  if (!required.dryRun && options.handoff?.token !== undefined) {
    const receipt = yield* options.handoff.consume(options.handoff.token);
    if (receipt !== undefined) {
      const consumed: UpdateResult = {
        ...(receipt.coreFailure === undefined ? {} : { coreFailure: receipt.coreFailure }),
        updatedCore: receipt.updatedCore,
        updatedPlugins: receipt.updatedPlugins,
        ...(receipt.pluginResults === undefined ? {} : { pluginResults: receipt.pluginResults }),
        ...(receipt.hasFailures === undefined ? {} : { hasFailures: receipt.hasFailures }),
        ...(receipt.coreBlocked === undefined ? {} : { coreBlocked: receipt.coreBlocked }),
        ...(receipt.coreUpdateAvailable === undefined
          ? {}
          : { coreUpdateAvailable: receipt.coreUpdateAvailable }),
      };
      return consumed;
    }
    return yield* Effect.fail(
      new UpdateNetworkError({
        message: "The one-shot update replacement receipt is missing or was already consumed.",
        url: "state://update/handoff",
        remediation:
          "Rerun `lando update` to start a fresh replacement; do not re-invoke a consumed handoff token.",
      }),
    );
  }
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
