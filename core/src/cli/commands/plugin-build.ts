import { open, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { validatePluginManifest } from "@lando/engine/operations/plugin-install";

import {
  annotateFailureRole,
  commandCompletionFromExitCode,
  failureDefectCause,
  mergeFailure,
  resolveCommandCompletion,
} from "@lando/sdk/command-result";
import { FileIoError, PluginManifestError } from "@lando/sdk/errors";
import { uiVerdict } from "@lando/sdk/ui";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, DateTime, Effect, Exit, Schema } from "effect";
import { preparePluginAuthoring } from "../../plugins/authoring-kit";
import { warnAboutUndeclaredDestructiveCommands } from "../../plugins/authoring-kit/command-warnings";
import { type RenderContext, renderUiResult } from "../ui-render";
import { bunSelfRun } from "./bun-self-runner";
import { publishOptionalEvent } from "./optional-event-publish";
import { PluginBuildMixedTreeError, assertNoMixedTrees } from "./plugin-build-files";
import { preflightPluginBuildReceipt, publishPluginBuild } from "./plugin-build-output";
import {
  commandError,
  declarationRootDir,
  declarationTsconfigContents,
  entriesFromExports,
  readPackageJson,
  writeArtifactPackageJson,
} from "./plugin-build-package";
import { checkBuildStage, openBuildStage } from "./plugin-build-stage";
import { resolvePluginPackageRoot } from "./plugin-package-root";

export { PluginBuildMixedTreeError };

export interface PluginBuildOptions {
  readonly cwd?: string;
  readonly execPath?: string;
  /** A publish dry run may compile but must not recover a previous incomplete transaction. */
  readonly recoverPending?: boolean;
}

export interface PluginBuildResult {
  readonly pluginName: string;
  readonly pluginRoot: string;
  readonly entrypoints: ReadonlyArray<string>;
  readonly outputs: ReadonlyArray<string>;
  readonly exitCode: number;
}

export const PluginBuildResultSchema = Schema.Struct({
  pluginName: Schema.String,
  pluginRoot: Schema.String,
  entrypoints: Schema.Array(Schema.String),
  outputs: Schema.Array(Schema.String),
  exitCode: Schema.Number,
});

const declarationTsconfigName = () => `.lando-plugin-build.${crypto.randomUUID()}.tsconfig.json`;

const declarationConfigError = (path: string, action: string, cause: unknown): FileIoError =>
  new FileIoError({
    message: `Unable to ${action} the temporary plugin declaration config at ${path}.`,
    path,
    cause,
    remediation: `Inspect ${path} and the plugin directory permissions, then retry the build.`,
  });

const buildPlugin = Effect.fn("PluginBuild.build")(function* (options: PluginBuildOptions) {
  const proposed = yield* resolvePluginPackageRoot(options.cwd, "meta:plugin:build");
  const pluginRoot = yield* Effect.tryPromise({
    try: () => realpath(proposed),
    catch: () =>
      commandError("Unable to resolve the plugin directory.", "Check the plugin directory, then retry."),
  });
  const { manifest } = yield* Effect.tryPromise({
    try: () => validatePluginManifest(pluginRoot),
    catch: (cause) =>
      cause instanceof PluginManifestError
        ? cause
        : new PluginManifestError({
            message: `Plugin manifest validation failed in ${pluginRoot}.`,
            issues: [{ path: [], message: String(cause) }],
            remediation: `Check package.json in ${pluginRoot} and correct the reported manifest issues.`,
          }),
  });
  yield* warnAboutUndeclaredDestructiveCommands(manifest);
  const pkg = yield* Effect.tryPromise({
    try: () => readPackageJson(pluginRoot),
    catch: (cause) =>
      cause instanceof PluginManifestError
        ? cause
        : new PluginManifestError({
            message: `Unable to read package.json in ${pluginRoot}.`,
            issues: [{ path: [], message: String(cause) }],
            remediation: `Make package.json in ${pluginRoot} readable and valid JSON.`,
          }),
  });
  const entries = yield* Effect.tryPromise({
    try: async () => entriesFromExports(pluginRoot, pkg.exports),
    catch: (cause) =>
      cause instanceof PluginManifestError ? cause : commandError("Invalid package exports.", String(cause)),
  });
  yield* Effect.tryPromise({
    try: () => assertNoMixedTrees(pluginRoot, entries),
    catch: (cause) =>
      cause instanceof PluginBuildMixedTreeError
        ? cause
        : new PluginBuildMixedTreeError({
            message: `Unable to inspect plugin source tree at ${pluginRoot}.`,
            remediation: String(cause),
            path: join(pluginRoot, "src"),
          }),
  });
  yield* preflightPluginBuildReceipt(pluginRoot);
  // A Lando-managed project builds with the compiler and declarations this build provides,
  // so the declaration step never resolves a registry package or a host PATH entry.
  const authoring = yield* preparePluginAuthoring(pluginRoot);
  const typescriptArgv =
    authoring.kind === "managed" ? ["run", "./node_modules/typescript/bin/tsc"] : ["x", "tsc"];
  const stage = yield* openBuildStage(pluginRoot);
  const callerSubsystem = `plugin-authoring:meta:plugin:build:${manifest.name}`;
  const buildRoot = declarationRootDir(entries);
  const buildArgv = [
    "build",
    ...entries.map((entry) => entry.source),
    "--outdir",
    stage.relative,
    "--root",
    buildRoot,
    "--target",
    "bun",
    "--format",
    "esm",
    "--splitting",
    "--external",
    "@lando/sdk",
    "--external",
    "@lando/sdk/*",
    "--external",
    "effect",
    "--external",
    "effect/*",
  ];
  yield* publishOptionalEvent({
    _tag: "cli-meta:plugin:build-start",
    pluginName: manifest.name,
    pluginRoot,
    entrypoints: entries.map((entry) => entry.source),
    timestamp: DateTime.formatIso(yield* DateTime.now),
  });
  const build = yield* bunSelfRun({
    blockOnPostEventFailure: true,
    argv: buildArgv,
    cwd: pluginRoot,
    verb: "build",
    callerSubsystem,
    ...(options.execPath === undefined ? {} : { execPath: options.execPath }),
  });
  let declarationExitCode = 0;
  if (build.exitCode === 0) {
    const configContents = yield* Effect.tryPromise({
      try: () => declarationTsconfigContents(pluginRoot, entries, stage.relative),
      catch: (cause) => declarationConfigError(join(pluginRoot, "tsconfig.json"), "read", cause),
    });
    const configName = declarationTsconfigName();
    const configPath = join(pluginRoot, configName);
    const declarations = yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => ({ file: await open(configPath, "wx", 0o600), path: configPath }),
        catch: (cause) => declarationConfigError(configPath, "create", cause),
      }),
      ({ file }) =>
        Effect.gen(function* () {
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* Effect.tryPromise({
                try: () => file.writeFile(configContents),
                catch: (cause) => declarationConfigError(configPath, "write", cause),
              });
              yield* Effect.tryPromise({
                try: () => file.close(),
                catch: (cause) => declarationConfigError(configPath, "close", cause),
              });
            }),
          );
          return yield* bunSelfRun({
            blockOnPostEventFailure: true,
            argv: [...typescriptArgv, "--project", configName],
            cwd: pluginRoot,
            verb: "build",
            callerSubsystem,
            ...(options.execPath === undefined ? {} : { execPath: options.execPath }),
          });
        }),
      ({ file, path }, exit) =>
        Effect.gen(function* () {
          const closeExit = yield* Effect.exit(
            Effect.tryPromise({
              try: () => file.close(),
              catch: (cause) => declarationConfigError(path, "close", cause),
            }),
          );
          const removeExit = yield* Effect.exit(
            Effect.tryPromise({
              try: () => rm(path, { force: true }),
              catch: (cause) => declarationConfigError(path, "remove", cause),
            }),
          );
          let cleanupCause: Cause.Cause<FileIoError> = Cause.empty;
          if (Exit.isFailure(closeExit))
            cleanupCause = mergeFailure(cleanupCause, closeExit.cause, "cleanup");
          if (Exit.isFailure(removeExit))
            cleanupCause = mergeFailure(cleanupCause, removeExit.cause, "cleanup");
          if (cleanupCause.reasons.length === 0) return;
          if (Exit.isSuccess(exit) && exit.value.exitCode !== 0) {
            const completion = resolveCommandCompletion("meta:plugin:build", exit.value, (result) =>
              commandCompletionFromExitCode(result.exitCode),
            );
            if (completion._tag === "failure") {
              return yield* Effect.failCause(
                failureDefectCause(mergeFailure(Cause.fail(completion.error), cleanupCause, "cleanup")),
              );
            }
          }
          return yield* Effect.failCause(failureDefectCause(annotateFailureRole(cleanupCause, "cleanup")));
        }),
    );
    declarationExitCode = declarations.exitCode;
  }
  const exitCode = build.exitCode === 0 ? declarationExitCode : build.exitCode;
  let outputs: readonly string[] = [];
  if (exitCode === 0) {
    yield* Effect.tryPromise({
      try: async () => {
        await checkBuildStage(stage);
        await writeArtifactPackageJson(stage.path, pkg, entries);
      },
      catch: (cause) =>
        new FileIoError({
          message: "Unable to write the staged plugin package.json.",
          path: join(stage.path, "package.json"),
          cause,
          remediation: "Check the plugin directory permissions, then rerun the build.",
        }),
    });
    outputs = yield* publishPluginBuild(pluginRoot, stage, entries, options.recoverPending !== false);
  }
  yield* publishOptionalEvent({
    _tag: "cli-meta:plugin:build-complete",
    pluginName: manifest.name,
    pluginRoot,
    entrypoints: entries.map((entry) => entry.source),
    outputs,
    exitCode,
    timestamp: DateTime.formatIso(yield* DateTime.now),
  });
  const completed: PluginBuildResult = {
    pluginName: manifest.name,
    pluginRoot,
    entrypoints: entries.map((entry) => entry.source),
    outputs,
    exitCode,
  };
  return completed;
});

export const pluginBuild = (options: PluginBuildOptions = {}) =>
  buildPlugin(options).pipe(Effect.scoped, Effect.provide(PrivateFileAccessService.layer));

export const renderPluginBuildResult = (result: PluginBuildResult, ctx?: RenderContext): string =>
  renderUiResult(
    uiVerdict({
      title: result.exitCode === 0 ? `Built ${result.pluginName}` : `Build failed · ${result.pluginName}`,
      tone: result.exitCode === 0 ? "ok" : "error",
      ...(result.exitCode === 0 ? {} : { subtitle: `exit ${result.exitCode}` }),
      kv: [
        { label: "Entrypoints", value: result.entrypoints.join(", ") || "—" },
        { label: "Outputs", value: result.outputs.join(", ") || "—" },
      ],
    }),
    ctx,
    () =>
      [
        `plugin-build: ${result.pluginName}`,
        `entrypoints: ${result.entrypoints.join(", ")}`,
        `outputs: ${result.outputs.join(", ")}`,
        `result: ${result.exitCode === 0 ? "built" : `failed (exit ${result.exitCode})`}`,
      ].join("\n"),
  );
