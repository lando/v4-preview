import { basename } from "node:path";
import { describeConfigKey } from "@lando/engine/config-write/key-schema";
import { type AppConfigResult, AppConfigResultSchema } from "@lando/engine/operations/app-config-result";
import { type AppConfigViewOptions, appConfigView } from "@lando/engine/operations/app-config-view";
import * as Writes from "@lando/engine/operations/app-config-write";
import {
  collectAuthoredRedactionTokens,
  registerLandofileRedaction,
  withEventCommandRedaction,
} from "@lando/engine/services/app-plan-redaction";
import { findAppRoot } from "@lando/landofile/discovery";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { isPlainRecord } from "@lando/sdk/landofile";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { LandofileShape } from "@lando/sdk/schema";
import {
  type UiBlock,
  type UiKvItem,
  type UiRow,
  type UiSection,
  type UiTone,
  uiCode,
  uiDocument,
  uiKv,
  uiRows,
  uiSection,
  uiText,
} from "@lando/sdk/ui";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { Effect, Schema } from "effect";
import { createDefaultEditorRunner } from "../../recipes/prompts/editor-command";
import { CliInvocation } from "../../runtime/invocation-context";
import type { RedactComponent, ResultDocument } from "../diagnostic-report";
import { type RenderContext, type UiDocumentResult, uiDocumentResult } from "../renderer-boundary";
import { presentConfigKeyDescription } from "./config-key-render";
import { configRedactionTokens, maskSelectionByName } from "./config-redaction";
import {
  type ConfigPresentation,
  presentConfigValue,
  renderConfigPresentation,
  resultDocument,
  resultPanel,
} from "./config-text";
import { presentConfigWriteResult } from "./config-write-render";
import { formatAuthoredYaml, formatConfigValueYaml } from "./config-yaml";
import { hostEventStatusesForPlan, renderHostEventStatuses } from "./host-event-status";
import { countLabel } from "./panel-counts";

export { type AppConfigResult, AppConfigResultSchema };
export type AppConfigSubcommand = NonNullable<AppConfigViewOptions["subcommand"]>;
type ReadOptions = AppConfigViewOptions & {
  readonly subcommand?: "view" | "get" | "describe";
  readonly local?: never;
};
type EditOptions = Writes.AppConfigEditOptions & { readonly editor?: string };
export type AppConfigOptions = { readonly format?: "json" | "yaml" | "table" } & (
  | ReadOptions
  | (Writes.AppConfigSetOptions & { readonly subcommand: "set" })
  | (Writes.AppConfigUnsetOptions & { readonly subcommand: "unset" })
  | (Writes.AppConfigValidateOptions & { readonly subcommand: "validate" })
  | (EditOptions & { readonly subcommand: "edit" })
);

export const appConfigRedactionTokens = (result: unknown): readonly string[] => {
  if (result === null || typeof result !== "object") return [];
  // Command-result tokens stay substring-only; whole-token was registered during view.
  if (!("redactionTokens" in result) && "landofile" in result && Schema.is(LandofileShape)(result.landofile))
    return collectAuthoredRedactionTokens(result.landofile, undefined).substring;
  return configRedactionTokens(result);
};

/** Describes a Landofile key from the Landofile schema; needs no app. */
export const describeAppConfig = (options: Pick<AppConfigOptions, "key" | "path">) =>
  describeConfigKey("app", options.key ?? options.path).pipe(
    Effect.map((description) => ({ subcommand: "describe" as const, ...description })),
  );

export const appConfigSet = (options: Writes.AppConfigSetOptions & { readonly subcommand?: "set" }) =>
  Writes.appConfigSet(options);
export const appConfigUnset = (options: Writes.AppConfigUnsetOptions & { readonly subcommand?: "unset" }) =>
  Writes.appConfigUnset(options);
export const appConfigValidate = (
  options: Writes.AppConfigValidateOptions & { readonly subcommand?: "validate" },
) => Writes.appConfigValidate(options);
export const appConfigEdit = (options: EditOptions & { readonly subcommand?: "edit" }) =>
  Effect.flatMap(CliInvocation, ({ env }) =>
    Writes.appConfigEdit({
      ...options,
      editorRunner:
        options.editorRunner ??
        createDefaultEditorRunner(
          options.editor === undefined
            ? { env }
            : { env: { ...env, EDITOR: options.editor, VISUAL: options.editor } },
        ),
    }),
  );

export const appConfigGet = (options: ReadOptions) =>
  appConfigView({ ...options, subcommand: "get" }).pipe(
    Effect.flatMap((inspected) =>
      Schema.decodeUnknownEffect(Schema.toType(AppConfigResultSchema))(inspected).pipe(
        Effect.orDie,
        Effect.map((result) => ({ ...result, redactionTokens: inspected.redactionTokens })),
      ),
    ),
  );

/**
 * Read the table's metadata straight from the authored mapping. A merged
 * view is source data, so it may still carry unresolved expressions in typed
 * fields; decoding it as a finished Landofile would hide the authored
 * name, services, and recipe. Anything that is not a mapping yields no metadata.
 */
const authoredMetadata = (landofile: unknown) => {
  const mapping = isPlainRecord(landofile) ? landofile : {};
  const recipe = isPlainRecord(mapping.recipe) ? mapping.recipe.id : undefined;
  const recipeVersion =
    isPlainRecord(mapping.recipe) &&
    typeof mapping.recipe.version === "string" &&
    mapping.recipe.version.trim().length > 0
      ? mapping.recipe.version
      : undefined;
  return {
    services: Object.keys(isPlainRecord(mapping.services) ? mapping.services : {}),
    recipe: typeof recipe === "string" ? recipe : undefined,
    recipeVersion,
  };
};

const hostEventTone = (status: "active" | "skipped" | "deduped"): UiTone =>
  status === "active" ? "ok" : status === "skipped" ? "skipped" : "info";

// These filenames travel to the presenter only, outside AppConfigResultSchema.
type LayerMetadata = { readonly layerFiles?: readonly string[] };

const servicePreview = (services: readonly string[], field: (text: string) => string): string => {
  const shown: string[] = [];
  for (const name of services.slice(0, 3)) {
    const escaped = field(name);
    if ([...shown, escaped].join(", ").length > 48) break;
    shown.push(escaped);
  }
  if (shown.length === 0) return String(services.length);
  const remaining = services.length - shown.length;
  return shown.join(", ") + (remaining > 0 ? ` (+${remaining} more)` : "");
};

const viewFooter = (label: string, lines = 0) => {
  const hint = lines >= 24 ? "Try --summary or --path services.web" : "";
  const footer = [label, hint].filter(Boolean).join(" · ");
  return footer ? { footer } : {};
};

const summaryResult = (items: UiKvItem[], subtitle: string, footer: string) =>
  uiDocumentResult(
    uiDocument({ title: "App config", tone: "info", subtitle, blocks: [uiKv(items)], ...viewFooter(footer) }),
    () => items.map(({ label, value }) => `${label.toLowerCase()}\t${value}`).join("\n"),
  );

type AppConfigViewResult = Extract<
  AppConfigResult,
  { readonly landofile: unknown } | { readonly layers: unknown }
> &
  LayerMetadata;

/** Builds a view from the masked, encoded result. */
const presentAppConfigView = (result: AppConfigViewResult, summary: boolean): UiDocumentResult => {
  const field = (text: string) => (summary ? escapeDiagnosticText(text) : text);
  const plain = () => tableText(result);
  if ("layers" in result) {
    const path = "path" in result ? result.path : undefined;
    const count = result.layers.length;
    const footer = count === 0 ? "" : countLabel(count, "layer");
    if (summary) {
      const files = result.layers.map(({ file }) => field(basename(file)));
      return summaryResult([{ label: "Layers", value: files.join(", ") || "(none)" }], "raw layers", footer);
    }
    let lines = 0;
    const sections: UiSection[] = result.layers.map((layer) => {
      const blocks: UiBlock[] = [uiKv([{ label: "File", value: layer.file }])];
      if (layer.document === undefined) {
        blocks.push(uiText("(not set in this layer)", { dim: true }));
      } else {
        const yaml = formatAuthoredYaml(layer.document);
        lines += yaml.split("\n", 24).length;
        blocks.push(uiCode(yaml, { language: "yaml" }));
      }
      return uiSection(`${layer.layer} · ${layer.form}`, blocks);
    });
    return uiDocumentResult(
      uiDocument({
        title: "App config",
        tone: "info",
        subtitle: path === undefined ? "raw layers" : `raw layers · ${path}`,
        ...(sections.length === 0
          ? { blocks: [uiText("No Landofile layers found.", { dim: true })] }
          : { sections }),
        ...viewFooter(footer, path === undefined ? lines : 0),
      }),
      plain,
    );
  }

  const authored = authoredMetadata(result.landofile);
  const { services } = authored;
  const kv: UiKvItem[] = [{ label: "App", value: field(result.app) }];
  if (authored.recipe !== undefined) {
    const recipe = field(authored.recipe);
    const version = authored.recipeVersion === undefined ? undefined : field(authored.recipeVersion).trim();
    kv.push({ label: "Recipe", value: version === undefined ? recipe : `${recipe} ${version}` });
  }
  kv.push(
    services.length === 0
      ? { label: "Services", value: "(none)", muted: true }
      : { label: "Services", value: summary ? servicePreview(services, field) : services.join(", ") },
  );

  if (result.layerFiles?.length) kv.push({ label: "Layers", value: result.layerFiles.map(field).join(", ") });

  const sources = "sources" in result ? (result.sources ?? []) : [];
  const hostEvents = "hostEvents" in result ? (result.hostEvents ?? []) : [];
  const subtitle = result.source;
  const footer = services.length === 0 ? "" : countLabel(services.length, "service");
  if (summary) {
    if (sources.length) kv.push({ label: "Includes", value: String(sources.length) });
    if (hostEvents.length) kv.push({ label: "Host events", value: String(hostEvents.length) });
    return summaryResult(kv, subtitle, footer);
  }
  let lines = 0;
  const sections: UiSection[] = [];
  if ("landofile" in result) {
    const isEmpty = result.source === "resolved" && Object.keys(result.landofile).length === 0;
    if (!isEmpty) {
      const yaml =
        result.source === "resolved"
          ? formatConfigValueYaml(result.landofile)
          : formatAuthoredYaml(result.landofile);
      lines = yaml.split("\n", 24).length;
      sections.push(uiSection("Landofile", [uiCode(yaml, { language: "yaml" })]));
    }
  }

  if (sources.length > 0) {
    const sourceRows: UiRow[] = sources.map((source) => ({
      label: source.id,
      tone: "info",
      value: source.sha256.slice(0, 12),
    }));
    sections.push(uiSection("Includes", [uiRows(sourceRows)]));
  }

  if (hostEvents.length > 0) {
    const eventRows: UiRow[] = hostEvents.map((entry) => ({
      label: `${entry.event}[${entry.index}]`,
      tone: hostEventTone(entry.status),
      value: entry.status,
      ...(entry.reason === undefined ? {} : { detail: entry.reason }),
    }));
    sections.push(uiSection("Host events", [uiRows(eventRows)]));
  }

  return uiDocumentResult(
    uiDocument({
      title: "App config",
      tone: "info",
      subtitle,
      blocks: [uiKv(kv)],
      ...(sections.length === 0 ? {} : { sections }),
      ...viewFooter(footer, lines + sources.length + hostEvents.length),
    }),
    plain,
  );
};

const tableText = (result: AppConfigResult & LayerMetadata): string => {
  if ("layers" in result)
    return result.layers
      .map(
        (layer) =>
          `${layer.layer}\t${layer.file}\t${layer.document === undefined ? "" : JSON.stringify(layer.document)}`,
      )
      .join("\n");
  const authored = authoredMetadata("landofile" in result ? result.landofile : undefined);
  const { services } = authored;
  const lines = [
    `app\t${("app" in result ? result.app : undefined) ?? ""}`,
    `services\t${services.length === 0 ? "(none)" : services.join(", ")}`,
  ];
  if (authored.recipe !== undefined) lines.push(`recipe\t${authored.recipe}`);
  if (result.layerFiles?.length) lines.push(`layers\t${result.layerFiles.join(", ")}`);
  lines.push(...renderHostEventStatuses("hostEvents" in result ? (result.hostEvents ?? []) : []));
  return lines.join("\n");
};

/** The view's fields read the same encoded or decoded; the layer files are masked here because the schema omits them. */
const withLayerFiles = <A extends AppConfigResult>(
  masked: unknown,
  { layerFiles }: LayerMetadata,
  redact: RedactComponent,
) => ({
  ...(masked as A),
  ...(layerFiles === undefined ? {} : { layerFiles: layerFiles.map(redact) }),
});

const presentTable = (result: AppConfigResult & LayerMetadata): ResultDocument | string =>
  "value" in result
    ? presentConfigValue(result.value)
    : resultDocument((masked, redact) => tableText(withLayerFiles(masked, result, redact)));

const resolvedLandofileDocument = resultDocument((result) => {
  if (!isPlainRecord(result) || !isPlainRecord(result.landofile))
    throw new TypeError("Expected an encoded result with a resolved Landofile.");
  return emitYamlDocument(result.landofile, { blockText: true });
});

export const presentAppConfigResult = (
  result: AppConfigResult & LayerMetadata,
  format: "json" | "yaml" | "table",
  summary: boolean,
): ConfigPresentation => {
  if ("subcommand" in result && result.subcommand !== undefined) {
    if (result.subcommand === "describe") return presentConfigKeyDescription(result, "Landofile");
    if (result.subcommand === "get") return presentConfigValue(result.value);
    return (
      presentConfigWriteResult({
        file: result.filePath,
        subcommand: result.subcommand,
        key: "key" in result ? result.key : undefined,
        changed: "changed" in result ? result.changed : undefined,
        affectedPaths: "affectedPaths" in result ? result.affectedPaths : undefined,
        dryRun: result.dryRun,
        merged: "merged" in result ? result.merged : undefined,
        editSavedLabel: "Landofile",
        value: "value" in result ? result.value : undefined,
      }) ?? presentTable(result)
    );
  }
  if (format === "yaml" && result.source === "resolved" && "landofile" in result)
    return resolvedLandofileDocument;
  if (format !== "table") return presentTable(result);
  if (!("landofile" in result) && !("layers" in result)) return "value" in result ? presentTable(result) : "";
  return resultPanel((masked, redact) =>
    presentAppConfigView(
      withLayerFiles<AppConfigViewResult>(masked, result, redact),
      summary && !("path" in result),
    ),
  );
};

export const renderAppConfigResult = (
  result: AppConfigResult,
  format: "json" | "yaml" | "table" = "table",
  ctx?: RenderContext,
): string => {
  const masked = maskSelectionByName(result);
  return renderConfigPresentation(
    presentAppConfigResult(masked, format, false),
    AppConfigResultSchema,
    masked,
    ctx,
    appConfigRedactionTokens(result),
  );
};

export const appConfig = Effect.fn("AppConfig.run")(function* (options: AppConfigOptions = {}) {
  const { subcommand } = options;
  switch (subcommand) {
    case "describe":
      return yield* describeAppConfig(options);
    case "set":
      return yield* appConfigSet(options);
    case "unset":
      return yield* appConfigUnset(options);
    case "validate":
      return yield* appConfigValidate(options);
    case "edit":
      return yield* appConfigEdit(options);
    case "get":
      return yield* appConfigGet(options);
    case undefined:
    case "view": {
      const inspected = yield* appConfigView(options);
      const decoded = yield* Schema.decodeUnknownEffect(Schema.toType(AppConfigResultSchema))(inspected).pipe(
        Effect.orDie,
      );
      const result = {
        ...decoded,
        redactionTokens: inspected.redactionTokens,
        ...("layerFiles" in inspected ? { layerFiles: inspected.layerFiles } : {}),
      };
      if (!("source" in result) || result.source !== "resolved" || !("landofile" in result)) return result;
      const root = (yield* findAppRoot(options.cwd)) ?? (yield* discoveryCwd());
      const hostEvents = yield* hostEventStatusesForPlan({
        name: result.app,
        root,
        services: result.landofile.services ?? {},
        primary: result.landofile.primary,
        uncertainPaths: "pendingPaths" in inspected ? inspected.pendingPaths : undefined,
        ...(result.landofile.events === undefined ? {} : { events: result.landofile.events }),
      });
      if (hostEvents.length === 0) return result;
      // The attached statuses carry the global config's host steps, which the view's own
      // tokens never saw; collect theirs before the result can print.
      const values = yield* registerLandofileRedaction(
        yield* withEventCommandRedaction(
          { substring: result.redactionTokens, wholeToken: [], publicValues: new Set() },
          [result.landofile, { hostEvents: { attached: hostEvents.map(({ step }) => step) } }],
          { appRoot: root },
        ),
      );
      return { ...result, hostEvents, redactionTokens: values.substring };
    }
    default: {
      const exhaustive: never = subcommand;
      return exhaustive;
    }
  }
});
