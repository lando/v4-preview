import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { encodeLandofileSourceValue } from "@lando/sdk/landofile";
import {
  LandofileSourceValue,
  type ValidationIssue,
  formatValidationIssuePath,
  validationIssue,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { appConfigTarget } from "../config-write/app-config-file.ts";
import { changedLocations } from "../config-write/definition-edit.ts";
import { landofileSyntax } from "../config-write/document.ts";
import type { EditorRunner } from "../config-write/editor.ts";
import { editConfig, mutateConfig } from "../config-write/mutation.ts";
import { authoredMasking } from "../config-write/selector.ts";
import { variantTarget } from "../config-write/variant-target.ts";
import { runEditVerb, runSetVerb, runUnsetVerb } from "../config-write/verbs.ts";
import { type ValueType, writeValidationErrorFromIssues } from "../config-write/write-core.ts";
import { findDiscoveredLandofilePath, loadLandofileLayers } from "../services/landofile-live.ts";
import { setAppConfigBatch } from "./app-config-batch.ts";
import { setOutcome, unsetOutcome } from "./app-config-effective.ts";
import type { AppConfigResult } from "./app-config-result.ts";
import { appConfigDocument, appConfigStore } from "./app-config-write-document.ts";
import { warnSavedConfigFindings } from "./app-config-write-findings.ts";
import { canonicalAppRoot } from "./app-root-identity.ts";
import { checkRecipeOptionEdit } from "./recipe-options.ts";

interface AppConfigKeyOptions {
  readonly cwd?: string;
  readonly key?: string;
  readonly path?: string;
  readonly dryRun?: boolean;
  readonly local?: boolean | undefined;
  readonly editorRunner?: never;
}

export interface AppConfigSetOptions extends AppConfigKeyOptions {
  readonly value?: string;
  readonly batchSource?: string;
  readonly redactValue?: boolean;
  readonly type?: ValueType;
}

export interface AppConfigUnsetOptions extends AppConfigKeyOptions {
  readonly value?: never;
  readonly type?: never;
}

interface AppConfigDocumentOptions {
  readonly cwd?: string;
  readonly local?: never;
  readonly key?: never;
  readonly path?: never;
  readonly value?: never;
  readonly type?: never;
}

export interface AppConfigValidateOptions extends AppConfigDocumentOptions {
  readonly dryRun?: never;
  readonly editorRunner?: never;
}

export interface AppConfigEditOptions extends AppConfigDocumentOptions {
  readonly dryRun?: boolean;
  readonly editorRunner?: EditorRunner;
}

const missingKey = (verb: "set" | "unset", local?: boolean) =>
  new LandofileWriteValidationError({
    message: `\`app config ${verb}\` requires a <key.path>${verb === "set" ? " and a <value>" : ""}.`,
    file: "",
    issues: [validationIssue([], "Missing key path or value.")],
    remediation: `Usage: \`lando app config ${verb}${local ? " --local" : ""} <key.path>${verb === "set" ? " <value>" : ""}\`.`,
  });

export const mutationRoot = (cwd: string | undefined) =>
  findDiscoveredLandofilePath(cwd).pipe(Effect.flatMap(({ appRoot }) => canonicalAppRoot(appRoot)));

const warnMutationFindings = (
  root: string,
  file: string,
  outcome: {
    readonly changed: boolean;
    readonly dryRun: boolean;
    readonly affectedPaths: readonly string[];
    readonly changedPaths?: readonly string[] | undefined;
    readonly remainingIssues?: readonly ValidationIssue[] | undefined;
    readonly redactValue?: boolean | undefined;
  },
) =>
  outcome.changed && !outcome.dryRun
    ? warnSavedConfigFindings({
        root,
        file,
        changedPaths: outcome.changedPaths ?? outcome.affectedPaths,
        reported: outcome.remainingIssues ?? [],
        redactValue: outcome.redactValue,
      })
    : Effect.void;

export const appConfigSet = Effect.fn("AppConfig.set")(function* (options: AppConfigSetOptions) {
  if (options.batchSource !== undefined) {
    if (
      options.key !== undefined ||
      options.path !== undefined ||
      options.value !== undefined ||
      options.type !== undefined
    )
      return yield* Effect.fail(
        new LandofileWriteValidationError({
          file: "",
          message: "A batch cannot also set a single value.",
          issues: [validationIssue([], "Conflicting set inputs.")],
          remediation: "Pass only --from-file with optional --local and --dry-run.",
        }),
      );
    const root = yield* mutationRoot(options.cwd);
    const target = appConfigTarget(root, options.local ? "local" : "canonical");
    const outcome = yield* setAppConfigBatch(target, options.batchSource, options.dryRun === true);
    yield* warnMutationFindings(root, target.file, { ...outcome, redactValue: true });
    const { changedPaths, remainingIssues, ...receipt } = outcome;
    const result: Extract<AppConfigResult, { subcommand: "set" }> = receipt;
    return result;
  }
  const key = options.key ?? options.path;
  if (key === undefined || options.value === undefined)
    return yield* Effect.fail(missingKey("set", options.local));
  const { value: raw, type, redactValue } = options;
  const root = yield* mutationRoot(options.cwd);
  const target = appConfigTarget(root, options.local ? "local" : "canonical");
  const store = appConfigStore(target, "set");
  const dryRun = options.dryRun === true;
  const outcome = yield* mutateConfig(store, { verb: "set", dryRun }, (attempt) =>
    Effect.gen(function* () {
      const document = appConfigDocument(target, attempt, { verb: "set", key });
      const content = yield* document.readText;
      const checkedValue = yield* checkRecipeOptionEdit(
        { appRoot: root, targetFile: target.file, content },
        { key, raw, type, redactValue },
      );
      return yield* runSetVerb({
        ...document,
        readText: Effect.succeed(content),
        checkedValue,
        selectTarget: variantTarget,
        project: setOutcome(target),
        key,
        raw,
        type,
        redactValue,
        dryRun,
        masking: authoredMasking,
      });
    }),
  );
  yield* warnMutationFindings(root, store.file, { ...outcome, redactValue });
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
    ...outcome.projection,
  };
});

export const appConfigUnset = Effect.fn("AppConfig.unset")(function* (options: AppConfigUnsetOptions) {
  const key = options.key ?? options.path;
  if (key === undefined) return yield* Effect.fail(missingKey("unset", options.local));
  const root = yield* mutationRoot(options.cwd);
  const target = appConfigTarget(root, options.local ? "local" : "canonical");
  const store = appConfigStore(target, "unset");
  const dryRun = options.dryRun === true;
  const outcome = yield* mutateConfig(store, { verb: "unset", dryRun }, (attempt) =>
    runUnsetVerb({
      ...appConfigDocument(target, attempt, { verb: "unset", key }),
      selectTarget: variantTarget,
      project: unsetOutcome(target),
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
    ...outcome.projection,
  };
});

export const appConfigValidate = Effect.fn("AppConfig.validate")(function* (
  options: AppConfigValidateOptions,
) {
  const { appRoot } = yield* findDiscoveredLandofilePath(options.cwd);
  const { file: inputPath } = appConfigTarget(appRoot);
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

export const appConfigEdit = Effect.fn("AppConfig.edit")(function* (options: AppConfigEditOptions) {
  const root = yield* mutationRoot(options.cwd);
  const target = appConfigTarget(root);
  const store = appConfigStore(target, "edit");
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
        ...appConfigDocument(target, attempt, { verb: "edit" }),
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
