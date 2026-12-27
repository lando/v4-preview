import { join } from "node:path";
import { findReservedAppName, reservedLandofileNameError } from "@lando/landofile/app-resolution";
import { configEditRecoveryDir } from "@lando/paths";
import {
  type AppIdReservedError,
  type AppLockTimeoutError,
  ConfigError,
  LandofileWriteValidationError,
  type StateStoreError,
} from "@lando/sdk/errors";
import { encodeLandofileSourceValue } from "@lando/sdk/landofile";
import {
  LandofileSourceValue,
  type ValidationIssue,
  formatValidationIssuePath,
  validationIssue,
} from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Result, Schema } from "effect";
import {
  appConfigFileAtRoot,
  mutableAppConfigText,
  resolveAppConfigFile,
} from "../config-write/app-config-file.ts";
import { changedLocations } from "../config-write/definition-edit.ts";
import { landofileSyntax } from "../config-write/document.ts";
import type { EditorRunner } from "../config-write/editor.ts";
import { type ConfigWriteAttempt, configStore, editConfig, mutateConfig } from "../config-write/mutation.ts";
import { assertConfigReadable } from "../config-write/readiness.ts";
import { authoredMasking } from "../config-write/selector.ts";
import { variantTarget } from "../config-write/variant-target.ts";
import { runEditVerb, runSetVerb, runUnsetVerb } from "../config-write/verbs.ts";
import { type ValueType, writeValidationErrorFromIssues } from "../config-write/write-core.ts";
import {
  findDiscoveredLandofilePath,
  loadLandofileLayers,
  validateLandofileReplacement,
} from "../services/landofile-live.ts";
import { warnSavedConfigFindings } from "./app-config-write-findings.ts";
import { withAppMutationLock } from "./app-mutation-lock.ts";
import { canonicalAppRoot } from "./app-root-identity.ts";
// TEMPORARY value-file diagnostic (see config-write-debug.ts).
import { configWriteDebug } from "./config-write-debug.ts";
import { checkRecipeOptionEdit, warnUnusedRecipeOption } from "./recipe-options.ts";

export interface AppConfigWriteOptions {
  readonly key?: string;
  readonly path?: string;
  readonly value?: string;
  /** The value was read from a file or stdin (`--value-file`); failures must not echo it. */
  readonly redactValue?: boolean;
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
    remediation: `Usage: \`lando app config ${verb} <key.path>${verb === "set" ? " <value>` or `lando app config set <key.path> --value-file <path>" : ""}\`.`,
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
 * A reserved app name as an issue, so a write is judged for it like for any other problem. It has no
 * `source`: the name must read as the same issue before and after a write that repairs the file.
 */
const reservedNameIssues = (refusal: AppIdReservedError | undefined): readonly ValidationIssue[] =>
  refusal === undefined ? [] : [validationIssue(["name"], refusal.message, refusal.remediation)];

const invalidCandidateNameIssues = Effect.fnUntraced(function* (
  appRoot: string,
  file: string,
  content: string,
) {
  const document = yield* landofileSyntax(file, appRoot)
    .parse(content)
    .pipe(Effect.orElseSucceed(() => undefined));
  const found = yield* findReservedAppName(appRoot, new Map([["canonical", document]]));
  return reservedNameIssues(found?.refusal);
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
        editedKey !== undefined && content !== attempt.text
          ? warnUnusedRecipeOption(landofile, editedKey, file)
          : Effect.void,
      ),
      Effect.map((landofile) => reservedNameIssues(reservedLandofileNameError(landofile))),
      Effect.catchTag("LandofileWriteValidationError", (error) =>
        invalidCandidateNameIssues(appRoot, file, content).pipe(
          Effect.map((reserved) => [...error.issues, ...reserved]),
        ),
      ),
      Effect.map(
        (issues): Result.Result<undefined, readonly ValidationIssue[]> =>
          issues.length === 0 ? Result.succeed(undefined) : Result.fail(issues),
      ),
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

const warnMutationFindings = (
  root: string,
  file: string,
  outcome: {
    readonly changed: boolean;
    readonly dryRun: boolean;
    readonly affectedPaths: readonly string[];
    readonly remainingIssues?: readonly ValidationIssue[] | undefined;
  },
) =>
  outcome.changed && !outcome.dryRun
    ? Effect.sync(() =>
        // TEMPORARY value-file diagnostic (see configWriteDebug).
        configWriteDebug("write-findings-start", `changedPaths=${outcome.affectedPaths.length}`),
      ).pipe(
        Effect.andThen(
          warnSavedConfigFindings({
            root,
            file,
            changedPaths: outcome.affectedPaths,
            reported: outcome.remainingIssues ?? [],
          }),
        ),
        Effect.onExit((exit) =>
          Effect.sync(() => configWriteDebug("write-findings-end", `outcome=${exit._tag}`)),
        ),
      )
    : Effect.void;

export const appConfigSet = Effect.fn("AppConfig.set")(function* (options: AppConfigWriteOptions) {
  const key = options.key ?? options.path;
  if (key === undefined || options.value === undefined) return yield* Effect.fail(missingKey("set"));
  const { value: raw, type } = options;
  const root = yield* mutationRoot(options.cwd);
  // TEMPORARY value-file diagnostic (see configWriteDebug).
  configWriteDebug("write-root-resolved", "verb=set");
  const store = appConfigStore(root, "set");
  const dryRun = options.dryRun === true;
  const outcome = yield* mutateConfig(store, { verb: "set", dryRun }, (attempt) =>
    Effect.gen(function* () {
      // TEMPORARY value-file diagnostic (see configWriteDebug): the lock is
      // held and the current file has been read by this point.
      configWriteDebug("write-attempt-enter", `textBytes=${attempt.text.length}`);
      const checkedValue = yield* checkRecipeOptionEdit(
        { appRoot: root, targetFile: store.file, content: attempt.text },
        key,
        raw,
        type,
        options.redactValue === true,
      );
      // TEMPORARY value-file diagnostic (see configWriteDebug).
      configWriteDebug("write-recipe-check-complete");
      const verbOutcome = yield* runSetVerb({
        ...appConfigDocument(root, store.file, attempt, "set", key),
        checkedValue,
        selectTarget: variantTarget,
        key,
        raw,
        type,
        redactValue: options.redactValue === true,
        dryRun,
        masking: authoredMasking,
      });
      // TEMPORARY value-file diagnostic (see configWriteDebug): validation
      // and publication are done; lock release is next.
      configWriteDebug("write-verb-complete", `changed=${verbOutcome.changed ? "yes" : "no"}`);
      return verbOutcome;
    }),
  );
  // TEMPORARY value-file diagnostic (see configWriteDebug): the mutation
  // (lock, read, validate, write) is complete; findings lint is next.
  configWriteDebug(
    "write-mutation-complete",
    `verb=set changed=${outcome.changed ? "yes" : "no"} dryRun=${outcome.dryRun ? "yes" : "no"}`,
  );
  yield* warnMutationFindings(root, store.file, outcome);
  configWriteDebug("write-complete", "verb=set");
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
  yield* warnMutationFindings(root, store.file, outcome);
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

/**
 * Every location an edited buffer changed: all of them when the old text did not parse, none when
 * the new text has no plain YAML tree.
 */
const editedPaths = (
  root: string,
  file: string,
  change: { readonly before: string; readonly after: string },
) => {
  const { parse } = landofileSyntax(file, root);
  const before = parse(change.before).pipe(Effect.orElseSucceed(() => ({})));
  return Effect.all({ before, after: parse(change.after) }).pipe(
    Effect.map((trees) => changedLocations(trees.before, trees.after, trees).map(formatValidationIssuePath)),
    Effect.orElseSucceed((): string[] => []),
  );
};

export const appConfigEdit = Effect.fn("AppConfig.edit")(function* (options: AppConfigWriteOptions) {
  const root = yield* mutationRoot(options.cwd);
  const store = appConfigStore(root, "edit");
  const runner = options.editorRunner;
  const dryRun = options.dryRun === true;
  let change: { readonly before: string; readonly after: string } | undefined;
  const outcome = yield* editConfig(
    store,
    {
      dryRun,
      openEditor:
        runner === undefined ? undefined : (content) => runner({ name: "lando-config", content, cwd: root }),
    },
    (attempt) => {
      const { edited } = attempt;
      if (edited?.kind === "edited") change = { before: attempt.text, after: edited.content };
      return runEditVerb({
        ...appConfigDocument(root, store.file, attempt, "edit"),
        dryRun,
        openEditor: edited === undefined ? undefined : () => Effect.succeed(edited),
      });
    },
  );
  if (outcome.changed && !dryRun && change !== undefined)
    yield* warnSavedConfigFindings({
      root,
      file: store.file,
      changedPaths: yield* editedPaths(root, store.file, change),
      reported: [],
    });
  return { subcommand: "edit" as const, filePath: store.file, ...outcome };
});
