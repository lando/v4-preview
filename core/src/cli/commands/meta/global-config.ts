import { dirname } from "node:path";
import { describeConfigKey } from "@lando/engine/config-write/key-schema";
import { editConfig, mutateConfig } from "@lando/engine/config-write/mutation";
import { authoredMasking, readConfigValue } from "@lando/engine/config-write/selector";
import { runEditVerb, runSetVerb, runUnsetVerb } from "@lando/engine/config-write/verbs";
import type { ValueType } from "@lando/engine/config-write/write-core";
import { readGlobalLandofile } from "@lando/engine/global-app/catalog";
import type { GlobalMutationServices } from "@lando/engine/global-app/placement";
import { registerResolvedLandofileRedaction } from "@lando/engine/services/app-plan-redaction";
import { structuralRedaction } from "@lando/sdk/command-result";
import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { LandofileShape, type NamedLandofile, validationIssue } from "@lando/sdk/schema";
import { GlobalAppService } from "@lando/sdk/services";
import { type UiKvItem, type UiSection, uiCode, uiDocument, uiKv, uiSection } from "@lando/sdk/ui";
import { Effect } from "effect";
import { type EditorRunner, createDefaultEditorRunner } from "../../../recipes/prompts/editor-command";
import { CliInvocation } from "../../../runtime/invocation-context";
import { type RenderContext, type UiDocumentResult, uiDocumentResult } from "../../renderer-boundary";
import { presentConfigKeyDescription } from "../config-key-render";
import { configRedactionTokens, maskSelectionByName } from "../config-redaction";
import {
  type ConfigPresentation,
  presentConfigValue,
  renderConfigPresentation,
  resultPanel,
} from "../config-text";
import { presentConfigWriteResult } from "../config-write-render";
import { formatConfigValueYaml } from "../config-yaml";
import { countFooter } from "../panel-counts";
import {
  compileGlobalConfigDocument,
  globalConfigDocument,
  globalConfigStore,
  type requireMutableGlobalLandofile,
} from "./global-config-document";
import {
  type GlobalConfigResult,
  GlobalConfigResultSchema,
  type GlobalConfigViewResultSchema,
  type GlobalConfigWriteResultSchema,
} from "./global-config-result";

export const GLOBAL_CONFIG_SUBCOMMANDS = [
  "view",
  "get",
  "set",
  "unset",
  "edit",
  "validate",
  "describe",
] as const;
export type GlobalConfigSubcommand = Exclude<(typeof GLOBAL_CONFIG_SUBCOMMANDS)[number], "describe">;

export interface GlobalConfigOptions {
  /** `describe` is schema-only; `runGlobalConfig` dispatches it without the global app. */
  readonly subcommand?: (typeof GLOBAL_CONFIG_SUBCOMMANDS)[number];
  readonly key?: string;
  readonly value?: string;
  /** `--value-file <path>` (`-` for stdin); resolved to `value` by the command spec. */
  readonly valueFile?: string;
  /** The value was read from a file or stdin (`--value-file`); failures must not echo it. */
  readonly redactValue?: boolean;
  readonly type?: ValueType;
  readonly format?: "json" | "table";
  readonly path?: string;
  readonly dryRun?: boolean;
  readonly editor?: string;
  readonly userLandofilePath?: string;
  readonly editorRunner?: EditorRunner;
}

type GlobalConfigReadError = Effect.Error<
  ReturnType<typeof readGlobalLandofile | typeof registerResolvedLandofileRedaction>
>;
type GlobalConfigWriteError =
  | import("@lando/sdk/errors").GlobalAppError
  | import("@lando/sdk/errors").ConfigWriteConflictError
  | Effect.Error<ReturnType<typeof compileGlobalConfigDocument>>
  | Effect.Error<ReturnType<typeof requireMutableGlobalLandofile>>;

type GlobalConfigServices = Effect.Services<ReturnType<typeof readGlobalLandofile>> | GlobalMutationServices;
type GlobalConfigWriteReturn = Effect.fn.Return<
  Extract<typeof GlobalConfigWriteResultSchema.Type, { subcommand: "validate" }>,
  GlobalConfigWriteError,
  Effect.Services<ReturnType<typeof compileGlobalConfigDocument>>
>;
type GlobalConfigMutationReturn = Effect.fn.Return<
  Exclude<typeof GlobalConfigWriteResultSchema.Type, { subcommand: "validate" }>,
  GlobalConfigWriteError,
  Effect.Services<ReturnType<typeof compileGlobalConfigDocument>> | GlobalMutationServices
>;

const emptyGlobalLandofile: NamedLandofile = { name: "global", services: {} };

export const globalConfigSet = Effect.fn("GlobalConfig.set")(function* (
  options: GlobalConfigOptions,
  filePath: string,
): GlobalConfigMutationReturn {
  const key = options.key ?? options.path;
  const raw = options.value;
  if (key === undefined || raw === undefined) {
    return yield* Effect.fail(
      new LandofileWriteValidationError({
        message: "`lando global:config set` requires a <key.path> and a <value>.",
        file: filePath,
        issues: [validationIssue([], "Missing key path or value.")],
        remediation:
          "Usage: `lando global:config set <key.path> <value> [--type ...]`, or --value-file <path> instead of <value>.",
      }),
    );
  }
  const dryRun = options.dryRun === true;
  const outcome = yield* mutateConfig(
    globalConfigStore(filePath, "set"),
    { verb: "set", dryRun },
    (attempt) =>
      runSetVerb({
        ...globalConfigDocument(filePath, "set", attempt),
        key,
        raw,
        type: options.type,
        redactValue: options.redactValue === true,
        dryRun,
        masking: authoredMasking,
      }),
  );
  return {
    subcommand: "set",
    key,
    value: outcome.value,
    affectedPaths: outcome.affectedPaths,
    changed: outcome.changed,
    dryRun: outcome.dryRun,
    filePath,
  };
});

export const globalConfigUnset = Effect.fn("GlobalConfig.unset")(function* (
  options: GlobalConfigOptions,
  filePath: string,
): GlobalConfigMutationReturn {
  const key = options.key ?? options.path;
  if (key === undefined) {
    return yield* Effect.fail(
      new LandofileWriteValidationError({
        message: "`lando global:config unset` requires a <key.path>.",
        file: filePath,
        issues: [validationIssue([], "Missing key path.")],
        remediation: "Usage: `lando global:config unset <key.path>`.",
      }),
    );
  }
  const dryRun = options.dryRun === true;
  const outcome = yield* mutateConfig(
    globalConfigStore(filePath, "unset"),
    { verb: "unset", dryRun },
    (attempt) => runUnsetVerb({ ...globalConfigDocument(filePath, "unset", attempt), key, dryRun }),
  );
  return {
    subcommand: "unset",
    key,
    affectedPaths: outcome.affectedPaths,
    changed: outcome.changed,
    dryRun: outcome.dryRun,
    filePath,
  };
});

export const globalConfigValidate = Effect.fn("GlobalConfig.validate")(function* (
  filePath: string,
): GlobalConfigWriteReturn {
  yield* compileGlobalConfigDocument(filePath);
  return { subcommand: "validate", valid: true, issues: [], filePath };
});

export const globalConfigEdit = Effect.fn("GlobalConfig.edit")(function* (
  options: GlobalConfigOptions,
  filePath: string,
): GlobalConfigMutationReturn {
  const env = (yield* CliInvocation).env;
  const runner =
    options.editorRunner ??
    createDefaultEditorRunner(
      options.editor === undefined
        ? { env }
        : { env: { ...env, EDITOR: options.editor, VISUAL: options.editor } },
    );
  const dryRun = options.dryRun === true;
  const outcome = yield* editConfig(
    globalConfigStore(filePath, "edit"),
    {
      dryRun,
      openEditor: (text) =>
        runner({
          name: "lando-global-config",
          content: text.trim() === "" ? "name: global\n" : text,
          cwd: dirname(filePath),
        }),
    },
    (attempt) => {
      const { edited } = attempt;
      return runEditVerb({
        ...globalConfigDocument(filePath, "edit", attempt),
        dryRun,
        openEditor: edited === undefined ? undefined : () => Effect.succeed(edited),
      });
    },
  );
  return { subcommand: "edit", ...outcome, filePath };
});

export const presentGlobalConfigResult = (result: GlobalConfigResult): ConfigPresentation => {
  if (result.subcommand === "describe") return presentConfigKeyDescription(result, "Global Landofile");
  if (result.subcommand === "get" || "path" in result) {
    return presentConfigValue(result.value);
  }
  if (result.subcommand !== undefined) {
    return (
      presentConfigWriteResult({
        file: result.filePath,
        subcommand: result.subcommand,
        key: "key" in result ? result.key : undefined,
        changed: "changed" in result ? result.changed : undefined,
        affectedPaths: "affectedPaths" in result ? result.affectedPaths : undefined,
        dryRun: "dryRun" in result ? result.dryRun : undefined,
        merged: "merged" in result ? result.merged : undefined,
        editSavedLabel: "global-app Landofile",
        value: "value" in result ? result.value : undefined,
      }) ?? ""
    );
  }
  return resultPanel((masked) => presentGlobalConfigView(masked as GlobalConfigView));
};

/** The view's fields read the same encoded or decoded. */
type GlobalConfigView = typeof GlobalConfigViewResultSchema.Type;
const presentGlobalConfigView = (result: GlobalConfigView): UiDocumentResult => {
  const services = Object.keys(result.landofile.services ?? {});
  const sourceLabel = result.materialized ? "generated" : "not installed";
  const kv: UiKvItem[] = [
    { label: "App", value: result.app },
    { label: "Source", value: sourceLabel, tone: result.materialized ? "ok" : "skipped" },
    { label: "Dist", value: result.distLandofile },
    { label: "Overlay", value: result.userLandofile },
    services.length === 0
      ? { label: "Services", value: "(none)", muted: true }
      : { label: "Services", value: services.join(", ") },
  ];
  const sections: UiSection[] = [];
  if (result.materialized) {
    const yaml = formatConfigValueYaml(result.landofile);
    if (Object.keys(result.landofile).length > 0)
      sections.push(uiSection("Landofile", [uiCode(yaml, { language: "yaml" })]));
  }
  return uiDocumentResult(
    uiDocument({
      title: "Global config",
      tone: "info",
      blocks: [uiKv(kv)],
      ...(sections.length === 0 ? {} : { sections }),
      ...countFooter(services.length, "service"),
    }),
    () =>
      [
        `app\t${result.app}`,
        `source\t${sourceLabel}`,
        `dist\t${result.distLandofile}`,
        `overlay\t${result.userLandofile}`,
        `services\t${services.length === 0 ? "(none)" : services.join(", ")}`,
      ].join("\n"),
  );
};

export const renderGlobalConfigResult = (
  result: GlobalConfigResult,
  _format: "json" | "table" = "table",
  ctx?: RenderContext,
): string => {
  const masked = maskSelectionByName(result);
  return renderConfigPresentation(
    presentGlobalConfigResult(masked),
    GlobalConfigResultSchema,
    masked,
    ctx,
    configRedactionTokens(result),
  );
};

/** Describes a global Landofile key from the Landofile schema; reads no global app state. */
export const describeGlobalConfig = (options: Pick<GlobalConfigOptions, "key" | "path">) =>
  describeConfigKey("global", options.key ?? options.path).pipe(
    Effect.map((description) => ({ subcommand: "describe" as const, ...description })),
  );

const globalConfigView = Effect.fnUntraced(function* (): Effect.fn.Return<
  typeof GlobalConfigViewResultSchema.Type,
  GlobalConfigReadError,
  GlobalConfigServices
> {
  const loaded = yield* readGlobalLandofile();
  if (loaded.materialized) yield* registerResolvedLandofileRedaction(loaded.landofile);
  const { paths } = loaded;
  const landofile = loaded.materialized ? loaded.landofile.document : emptyGlobalLandofile;

  return {
    app: landofile.name,
    source: "global",
    materialized: loaded.materialized,
    distLandofile: paths.distLandofile,
    userLandofile: paths.userLandofile,
    paths,
    landofile,
  };
});

export const globalConfig = Effect.fn("GlobalConfig.run")(function* (
  options: GlobalConfigOptions & { readonly subcommand?: GlobalConfigSubcommand } = {},
): Effect.fn.Return<
  Exclude<GlobalConfigResult, { subcommand: "describe" }>,
  GlobalConfigReadError | GlobalConfigWriteError,
  GlobalConfigServices
> {
  const subcommand = options.subcommand ?? "view";
  if (subcommand === "view" || subcommand === "get") {
    const selector = subcommand === "get" ? (options.key ?? options.path) : options.path;
    if (subcommand === "get" && selector === undefined) {
      return yield* Effect.fail(
        new LandofileWriteValidationError({
          message: "`lando global:config get` requires a selector.",
          file: "",
          issues: [validationIssue([], "Missing key path.")],
          remediation: "Usage: `lando global:config get <key.path>`.",
        }),
      );
    }
    const view = yield* globalConfigView();
    if (selector === undefined) return view;
    const value = yield* readConfigValue(view.landofile, selector, view.userLandofile, {
      policy: structuralRedaction(LandofileShape, "type"),
    });
    return {
      ...(subcommand === "get" ? { subcommand, key: selector } : { source: "global", path: selector }),
      ...(value === undefined ? {} : { value }),
    };
  }
  let filePath = options.userLandofilePath;
  if (filePath === undefined) {
    const globalApp = yield* GlobalAppService;
    const paths = yield* globalApp.paths;
    filePath = paths.userLandofile;
  }
  if (subcommand === "set") return yield* globalConfigSet(options, filePath);
  if (subcommand === "unset") return yield* globalConfigUnset(options, filePath);
  if (subcommand === "edit") return yield* globalConfigEdit(options, filePath);
  if (subcommand === "validate") return yield* globalConfigValidate(filePath);
  const exhaustive: never = subcommand;
  return exhaustive;
});
