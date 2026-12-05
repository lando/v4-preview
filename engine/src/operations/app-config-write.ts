import { parseLandofile } from "@lando/landofile/parser";
import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { encodeLandofileSourceValue } from "@lando/sdk/landofile";
import { LandofileSourceValue, type ValidationIssue, validationIssue } from "@lando/sdk/schema";
import { Effect, Predicate, Result, Schema } from "effect";
import {
  appConfigFileAtRoot,
  appConfigSnapshotText,
  assertAppConfigSnapshot,
  mutableAppConfigText,
  readAppConfigSnapshot,
  resolveAppConfigFile,
  writeAppConfigFile,
} from "../config-write/app-config-file.ts";
import type { EditorRunner } from "../config-write/editor.ts";
import { assertConfigReadable } from "../config-write/readiness.ts";
import { runEditVerb, runSetVerb, runUnsetVerb } from "../config-write/verbs.ts";
import {
  type ValueType,
  emitConfigYaml,
  writeValidationErrorFromIssues,
} from "../config-write/write-core.ts";
import {
  findDiscoveredLandofilePath,
  loadLandofileLayers,
  validateLandofileReplacement,
} from "../services/landofile-live.ts";
import { HeldAppLockKeys, appMutationLockKey, withAppMutationLock } from "./app-mutation-lock.ts";
import { canonicalAppRoot } from "./app-root-identity.ts";

export interface AppConfigWriteOptions {
  readonly key?: string;
  readonly path?: string;
  readonly value?: string;
  readonly type?: ValueType;
  readonly dryRun?: boolean;
  readonly cwd?: string;
  readonly editorRunner?: EditorRunner;
}

const missingKey = (verb: string) =>
  new LandofileWriteValidationError({
    message: `\`app config ${verb}\` requires a <key.path>${verb === "set" ? " and a <value>" : ""}.`,
    file: "",
    issues: [validationIssue([], "Missing key path or value.")],
    remediation: `Usage: \`lando app config ${verb} <key.path>${verb === "set" ? " <value>" : ""}\`.`,
  });

const mutationIo = Effect.fnUntraced(function* (
  appRoot: string,
  options: AppConfigWriteOptions,
  verb: "set" | "unset" | "edit",
) {
  const { inputPath } = yield* appConfigFileAtRoot(appRoot, verb);
  if (
    verb === "edit" &&
    options.editorRunner !== undefined &&
    (yield* HeldAppLockKeys).has(appMutationLockKey(appRoot, appRoot, "user"))
  )
    return yield* Effect.fail(
      new LandofileWriteValidationError({
        file: inputPath,
        message: "Cannot open the editor while holding the app mutation lock.",
        issues: [validationIssue([], "The app is already being mutated by this operation.")],
        remediation: "Finish the current app mutation before running `lando app:config edit`.",
      }),
    );
  const snapshot = yield* assertConfigReadable(appRoot).pipe(
    Effect.andThen(readAppConfigSnapshot(inputPath)),
  );
  const content = appConfigSnapshotText(snapshot);
  const validateText = (content: string) =>
    validateLandofileReplacement({ appRoot, targetFile: inputPath, content }).pipe(
      Effect.map((): Result.Result<undefined, readonly ValidationIssue[]> => Result.succeed(undefined)),
      Effect.catchTag("LandofileWriteValidationError", (error) => Effect.succeed(Result.fail(error.issues))),
    );
  return {
    file: inputPath,
    dryRun: options.dryRun === true,
    snapshot,
    content,
    readText: verb === "edit" ? Effect.succeed(content) : mutableAppConfigText(inputPath, content, verb),
    editCommand: "lando app:config edit",
    schema: "LandofileShape" as const,
    parse: (content: string) =>
      parseLandofile({ file: inputPath, content, cwd: appRoot }).pipe(
        Effect.flatMap((value) =>
          Predicate.isObject(value) && !Array.isArray(value)
            ? Effect.succeed(value)
            : Effect.fail(
                writeValidationErrorFromIssues({
                  file: inputPath,
                  issues: [validationIssue([], "Expected a Landofile mapping.")],
                }),
              ),
        ),
      ),
    // A rejected candidate is a validation result; discovery, I/O, and sibling-layer
    // parse failures stay fatal so inference never mistakes them for a wrong type.
    decode: (next: unknown) =>
      Effect.fromResult(emitConfigYaml({ file: inputPath, value: next })).pipe(Effect.flatMap(validateText)),
    validateText,
    writeText: (file: string, text: string) => writeAppConfigFile(appRoot, file, text, snapshot, verb),
  };
});

const mutationRoot = (cwd: string | undefined) =>
  findDiscoveredLandofilePath(cwd).pipe(Effect.flatMap(({ appRoot }) => canonicalAppRoot(appRoot)));

const withConfigMutation = <A, E, R>(
  root: string,
  dryRun: boolean | undefined,
  body: Effect.Effect<A, E, R>,
) => (dryRun === true ? body : withAppMutationLock({ id: root, root, kind: "user" }, body));

export const appConfigSet = Effect.fn("AppConfig.set")(function* (options: AppConfigWriteOptions) {
  const key = options.key ?? options.path;
  if (key === undefined || options.value === undefined) return yield* Effect.fail(missingKey("set"));
  const { value: raw, type } = options;
  const root = yield* mutationRoot(options.cwd);
  const { file, outcome } = yield* withConfigMutation(
    root,
    options.dryRun,
    Effect.gen(function* () {
      const io = yield* mutationIo(root, options, "set");
      const outcome = yield* runSetVerb({ ...io, key, raw, type });
      return { file: io.file, outcome };
    }),
  );
  const value = yield* Schema.decodeUnknownEffect(LandofileSourceValue)(
    encodeLandofileSourceValue(outcome.value),
  ).pipe(Effect.orDie);
  return {
    subcommand: "set" as const,
    key,
    value,
    filePath: file,
    changed: outcome.changed,
    dryRun: outcome.dryRun,
  };
});

export const appConfigUnset = Effect.fn("AppConfig.unset")(function* (options: AppConfigWriteOptions) {
  const key = options.key ?? options.path;
  if (key === undefined) return yield* Effect.fail(missingKey("unset"));
  const root = yield* mutationRoot(options.cwd);
  return yield* withConfigMutation(
    root,
    options.dryRun,
    Effect.gen(function* () {
      const io = yield* mutationIo(root, options, "unset");
      const outcome = yield* runUnsetVerb({ ...io, key });
      return {
        subcommand: "unset" as const,
        key,
        filePath: io.file,
        changed: outcome.changed,
        dryRun: outcome.dryRun,
      };
    }),
  );
});

export const appConfigValidate = Effect.fn("AppConfig.validate")(function* (options: AppConfigWriteOptions) {
  const { appRoot, inputPath } = yield* resolveAppConfigFile(options.cwd, "validate");
  yield* loadLandofileLayers(appRoot, inputPath).pipe(
    Effect.catchTag("LandofileValidationError", (error) =>
      Effect.fail(writeValidationErrorFromIssues({ file: error.file, issues: error.issues })),
    ),
  );
  return { subcommand: "validate" as const, filePath: inputPath, valid: true as const, issues: [] };
});

export const appConfigEdit = Effect.fn("AppConfig.edit")(function* (options: AppConfigWriteOptions) {
  const root = yield* mutationRoot(options.cwd);
  const io = yield* mutationIo(root, options, "edit");
  const { file, content, snapshot } = io;
  const runner = options.editorRunner;
  // Holding the app lock while the editor waits would block other writers and lifecycle commands.
  const edited =
    runner === undefined
      ? undefined
      : yield* Effect.promise(() => runner({ name: "lando-config", content, cwd: root }));
  const assertCurrent = appConfigFileAtRoot(root, "edit").pipe(
    Effect.andThen(assertAppConfigSnapshot(file, snapshot, "edit")),
  );
  const edit = runEditVerb({
    ...io,
    openEditor: edited === undefined ? undefined : () => Effect.succeed(edited),
  });
  const save =
    edited?.kind === "edited"
      ? withConfigMutation(root, options.dryRun, assertCurrent.pipe(Effect.andThen(edit)))
      : edit;
  const outcome = yield* save;
  return { subcommand: "edit" as const, filePath: file, ...outcome };
});
