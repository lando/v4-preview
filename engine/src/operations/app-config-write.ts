import { join } from "node:path";
import { reservedAppNameError } from "@lando/landofile/app-resolution";
import { configEditRecoveryDir } from "@lando/paths";
import {
  type AppLockTimeoutError,
  ConfigError,
  LandofileWriteValidationError,
  type StateStoreError,
} from "@lando/sdk/errors";
import { encodeLandofileSourceValue } from "@lando/sdk/landofile";
import { LandofileSourceValue, type ValidationIssue, validationIssue } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option, Result, Schema } from "effect";
import {
  appConfigFileAtRoot,
  mutableAppConfigText,
  resolveAppConfigFile,
} from "../config-write/app-config-file.ts";
import { landofileSyntax } from "../config-write/document.ts";
import type { EditorRunner } from "../config-write/editor.ts";
import { type ConfigWriteAttempt, configStore, editConfig, mutateConfig } from "../config-write/mutation.ts";
import { assertConfigReadable } from "../config-write/readiness.ts";
import { variantTarget } from "../config-write/variant-target.ts";
import { runEditVerb, runSetVerb, runUnsetVerb } from "../config-write/verbs.ts";
import { type ValueType, writeValidationErrorFromIssues } from "../config-write/write-core.ts";
import {
  findDiscoveredLandofilePath,
  loadLandofileLayers,
  validateLandofileReplacement,
} from "../services/landofile-live.ts";
import { withAppMutationLock } from "./app-mutation-lock.ts";
import { canonicalAppRoot } from "./app-root-identity.ts";
import { checkRecipeOptionEdit, warnUnusedRecipeOption } from "./recipe-options.ts";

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

type AppConfigVerb = "set" | "unset" | "edit";

export const appConfigStore = (root: string, verb: AppConfigVerb) => {
  const file = join(root, ".lando.yml");
  return configStore({
    file,
    command: "lando app:config",
    commandId: "app:config",
    label: "app Landofile",
    ready: appConfigFileAtRoot(root, verb).pipe(Effect.andThen(assertConfigReadable(root))),
    readFailure: (cause) =>
      new ConfigError({
        message: `Failed to read ${file}`,
        path: file,
        cause,
        remediation: `Fix permissions on ${file} or restore it from version control.`,
      }),
    writeFailure: (cause) =>
      new ConfigError({
        message: `Failed to write ${file}`,
        path: file,
        cause,
        remediation: `Make ${file} and its parent directory writable, then retry.`,
      }),
    recoveryDir: PathsService.pipe(
      Effect.map((paths) => configEditRecoveryDir(paths.roots.userDataRoot, paths.platform)),
    ),
  }).lockedBy<AppLockTimeoutError | StateStoreError, PathsService | PrivateFileAccessService>((body) =>
    withAppMutationLock({ id: root, root, kind: "user" }, body),
  );
};

/**
 * Refuse a write that gives the app a reserved name. An app that already has one can still be edited,
 * so its owner can rename it or repair the file first.
 */
const refuseReservedRename = Effect.fnUntraced(function* (
  target: { readonly appRoot: string; readonly targetFile: string },
  name: string | undefined,
  change: { readonly before: string; readonly after: string },
) {
  const refusal = name === undefined ? undefined : reservedAppNameError(name);
  if (refusal === undefined || change.before === change.after) return;
  const before = yield* Effect.option(validateLandofileReplacement({ ...target, content: change.before }));
  if (Option.isSome(before)) {
    const previous = before.value.document.name;
    if (previous !== undefined && reservedAppNameError(previous)?.reserved === refusal.reserved) return;
    return yield* Effect.fail(refusal);
  }
  // The file was already invalid, so only its own `name` can be compared.
  const { parse } = landofileSyntax(target.targetFile, target.appRoot);
  const names = yield* Effect.option(
    Effect.all([parse(change.before), parse(change.after)]).pipe(
      Effect.map((trees) => trees.map((tree) => tree.name)),
    ),
  );
  if (Option.isNone(names) || names.value[0] !== names.value[1]) return yield* Effect.fail(refusal);
});

export const appConfigDocument = <ERead, EWrite, RRead>(
  appRoot: string,
  file: string,
  attempt: ConfigWriteAttempt<ERead, EWrite, RRead>,
  verb: AppConfigVerb,
  editedKey?: string,
) => {
  const validateText = (content: string) =>
    validateLandofileReplacement({ appRoot, targetFile: file, content }).pipe(
      Effect.tap((landofile) =>
        refuseReservedRename({ appRoot, targetFile: file }, landofile.document.name, {
          before: attempt.text,
          after: content,
        }),
      ),
      Effect.tap((landofile) =>
        editedKey !== undefined && content !== attempt.text
          ? warnUnusedRecipeOption(landofile, editedKey, file)
          : Effect.void,
      ),
      Effect.map((): Result.Result<undefined, readonly ValidationIssue[]> => Result.succeed(undefined)),
      Effect.catchTag("LandofileWriteValidationError", (error) => Effect.succeed(Result.fail(error.issues))),
    );
  return {
    file,
    readText: verb === "edit" ? Effect.succeed(attempt.text) : mutableAppConfigText(file, attempt.text, verb),
    configCommand: "lando app:config",
    schema: "LandofileShape" as const,
    syntax: landofileSyntax(file, appRoot),
    // A rejected candidate is a validation result; discovery, I/O, and sibling-layer
    // parse failures stay fatal so inference never mistakes them for a wrong type.
    validateText,
    writeText: attempt.writeText,
  };
};

export const mutationRoot = (cwd: string | undefined) =>
  findDiscoveredLandofilePath(cwd).pipe(Effect.flatMap(({ appRoot }) => canonicalAppRoot(appRoot)));

export const appConfigSet = Effect.fn("AppConfig.set")(function* (options: AppConfigWriteOptions) {
  const key = options.key ?? options.path;
  if (key === undefined || options.value === undefined) return yield* Effect.fail(missingKey("set"));
  const { value: raw, type } = options;
  const root = yield* mutationRoot(options.cwd);
  const store = appConfigStore(root, "set");
  const dryRun = options.dryRun === true;
  const outcome = yield* mutateConfig(store, { verb: "set", dryRun }, (attempt) =>
    Effect.gen(function* () {
      const checkedValue = yield* checkRecipeOptionEdit(
        { appRoot: root, targetFile: store.file, content: attempt.text },
        key,
        raw,
        type,
      );
      return yield* runSetVerb({
        ...appConfigDocument(root, store.file, attempt, "set", key),
        checkedValue,
        selectTarget: variantTarget,
        key,
        raw,
        type,
        dryRun,
      });
    }),
  );
  const value = yield* Schema.decodeUnknownEffect(LandofileSourceValue)(
    encodeLandofileSourceValue(outcome.value),
  ).pipe(Effect.orDie);
  return {
    subcommand: "set" as const,
    key: outcome.key,
    value,
    filePath: store.file,
    affectedPaths: outcome.affectedPaths,
    changed: outcome.changed,
    dryRun: outcome.dryRun,
  };
});

export const appConfigUnset = Effect.fn("AppConfig.unset")(function* (options: AppConfigWriteOptions) {
  const key = options.key ?? options.path;
  if (key === undefined) return yield* Effect.fail(missingKey("unset"));
  const root = yield* mutationRoot(options.cwd);
  const store = appConfigStore(root, "unset");
  const dryRun = options.dryRun === true;
  const outcome = yield* mutateConfig(store, { verb: "unset", dryRun }, (attempt) =>
    runUnsetVerb({
      ...appConfigDocument(root, store.file, attempt, "unset", key),
      selectTarget: variantTarget,
      key,
      dryRun,
    }),
  );
  return {
    subcommand: "unset" as const,
    affectedPaths: outcome.affectedPaths,
    key: outcome.key,
    filePath: store.file,
    changed: outcome.changed,
    dryRun: outcome.dryRun,
  };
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
  const store = appConfigStore(root, "edit");
  const runner = options.editorRunner;
  const dryRun = options.dryRun === true;
  const outcome = yield* editConfig(
    store,
    {
      dryRun,
      openEditor:
        runner === undefined ? undefined : (content) => runner({ name: "lando-config", content, cwd: root }),
    },
    (attempt) => {
      const { edited } = attempt;
      return runEditVerb({
        ...appConfigDocument(root, store.file, attempt, "edit"),
        dryRun,
        openEditor: edited === undefined ? undefined : () => Effect.succeed(edited),
      });
    },
  );
  return { subcommand: "edit" as const, filePath: store.file, ...outcome };
});
