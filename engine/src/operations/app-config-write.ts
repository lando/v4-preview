import { join } from "node:path";
import { parseLandofile } from "@lando/landofile/parser";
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
import { Effect, Predicate, Result, Schema } from "effect";
import {
  appConfigFileAtRoot,
  mutableAppConfigText,
  resolveAppConfigFile,
} from "../config-write/app-config-file.ts";
import type { EditorRunner } from "../config-write/editor.ts";
import { type ConfigWriteAttempt, configStore, editConfig, mutateConfig } from "../config-write/mutation.ts";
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
import { withAppMutationLock } from "./app-mutation-lock.ts";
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

type AppConfigVerb = "set" | "unset" | "edit";

const appConfigStore = (root: string, verb: AppConfigVerb) => {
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

const appConfigDocument = <ERead, EWrite, RRead>(
  appRoot: string,
  file: string,
  attempt: ConfigWriteAttempt<ERead, EWrite, RRead>,
  verb: AppConfigVerb,
) => {
  const validateText = (content: string) =>
    validateLandofileReplacement({ appRoot, targetFile: file, content }).pipe(
      Effect.map((): Result.Result<undefined, readonly ValidationIssue[]> => Result.succeed(undefined)),
      Effect.catchTag("LandofileWriteValidationError", (error) => Effect.succeed(Result.fail(error.issues))),
    );
  return {
    file,
    readText: verb === "edit" ? Effect.succeed(attempt.text) : mutableAppConfigText(file, attempt.text, verb),
    configCommand: "lando app:config",
    schema: "LandofileShape" as const,
    parse: (content: string) =>
      parseLandofile({ file, content, cwd: appRoot }).pipe(
        Effect.flatMap((value) =>
          Predicate.isObject(value) && !Array.isArray(value)
            ? Effect.succeed(value)
            : Effect.fail(
                writeValidationErrorFromIssues({
                  file,
                  issues: [validationIssue([], "Expected a Landofile mapping.")],
                }),
              ),
        ),
      ),
    // A rejected candidate is a validation result; discovery, I/O, and sibling-layer
    // parse failures stay fatal so inference never mistakes them for a wrong type.
    decode: (next: unknown) =>
      Effect.fromResult(emitConfigYaml({ file, value: next })).pipe(Effect.flatMap(validateText)),
    validateText,
    writeText: attempt.writeText,
  };
};

const mutationRoot = (cwd: string | undefined) =>
  findDiscoveredLandofilePath(cwd).pipe(Effect.flatMap(({ appRoot }) => canonicalAppRoot(appRoot)));

export const appConfigSet = Effect.fn("AppConfig.set")(function* (options: AppConfigWriteOptions) {
  const key = options.key ?? options.path;
  if (key === undefined || options.value === undefined) return yield* Effect.fail(missingKey("set"));
  const { value: raw, type } = options;
  const root = yield* mutationRoot(options.cwd);
  const store = appConfigStore(root, "set");
  const dryRun = options.dryRun === true;
  const outcome = yield* mutateConfig(store, { verb: "set", dryRun }, (attempt) =>
    runSetVerb({
      ...appConfigDocument(root, store.file, attempt, "set"),
      key,
      raw,
      type,
      dryRun,
    }),
  );
  const value = yield* Schema.decodeUnknownEffect(LandofileSourceValue)(
    encodeLandofileSourceValue(outcome.value),
  ).pipe(Effect.orDie);
  return {
    subcommand: "set" as const,
    key,
    value,
    filePath: store.file,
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
      ...appConfigDocument(root, store.file, attempt, "unset"),
      key,
      dryRun,
    }),
  );
  return {
    subcommand: "unset" as const,
    key,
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
