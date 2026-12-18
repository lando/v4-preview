import { describeConfigKey } from "@lando/engine/config-write/key-schema";
import { type AppConfigResult, AppConfigResultSchema } from "@lando/engine/operations/app-config-result";
import { type AppConfigViewOptions, appConfigView } from "@lando/engine/operations/app-config-view";
import * as Writes from "@lando/engine/operations/app-config-write";
import { collectAuthoredRedactionTokens } from "@lando/engine/services/app-plan-redaction";
import { findAppRoot } from "@lando/landofile/discovery";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { emitLandofileYaml, isPlainRecord } from "@lando/sdk/landofile";
import { LandofileShape } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { createDefaultEditorRunner } from "../../recipes/prompts/editor-command";
import { CliInvocation } from "../../runtime/invocation-context";
import type { RenderContext } from "../renderer-boundary";
import { renderConfigKeyDescription } from "./config-key-render";
import { configRedactionTokens } from "./config-redaction";
import { renderConfigWriteResult } from "./config-write-render";
import { hostEventStatusesForPlan, renderHostEventStatuses } from "./host-event-status";

export { type AppConfigResult, AppConfigResultSchema };
export type AppConfigSubcommand = NonNullable<AppConfigViewOptions["subcommand"]>;
export interface AppConfigOptions extends AppConfigViewOptions, Writes.AppConfigWriteOptions {
  readonly format?: "json" | "yaml" | "table";
  readonly editor?: string;
}

export const appConfigRedactionTokens = (result: unknown): readonly string[] => {
  if (result === null || typeof result !== "object") return [];
  // Command-result tokens stay substring-only; whole-token was registered during view.
  if ("redactionTokens" in result && Array.isArray(result.redactionTokens))
    return result.redactionTokens.filter((token): token is string => typeof token === "string");
  if ("landofile" in result && Schema.is(LandofileShape)(result.landofile))
    return collectAuthoredRedactionTokens(result.landofile, undefined).substring;
  return configRedactionTokens(result);
};

/** Describes a Landofile key from the Landofile schema; needs no app. */
export const describeAppConfig = (options: Pick<AppConfigOptions, "key" | "path">) =>
  describeConfigKey("app", options.key ?? options.path).pipe(
    Effect.map((description) => ({ subcommand: "describe" as const, ...description })),
  );

export const appConfigSet = (options: AppConfigOptions) => Writes.appConfigSet(options);
export const appConfigUnset = (options: AppConfigOptions) => Writes.appConfigUnset(options);
export const appConfigValidate = (options: AppConfigOptions) => Writes.appConfigValidate(options);
export const appConfigEdit = (options: AppConfigOptions) =>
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

export const appConfigGet = (options: AppConfigOptions) =>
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
  const recipe = isPlainRecord(mapping.recipe) ? mapping.recipe.id : mapping.recipe;
  return {
    name: typeof mapping.name === "string" ? mapping.name : undefined,
    services: Object.keys(isPlainRecord(mapping.services) ? mapping.services : {}),
    recipe: typeof recipe === "string" ? recipe : undefined,
  };
};

const tableRender = (result: AppConfigResult): string => {
  if ("layers" in result)
    return result.layers
      .map(
        (layer) =>
          `${layer.layer}\t${layer.file}\t${layer.document === undefined ? "" : JSON.stringify(layer.document)}`,
      )
      .join("\n");
  if ("value" in result)
    return result.value === undefined
      ? ""
      : result.value !== null && typeof result.value === "object"
        ? JSON.stringify(result.value)
        : String(result.value);
  const authored = authoredMetadata("landofile" in result ? result.landofile : undefined);
  const app = ("app" in result ? result.app : undefined) ?? authored.name ?? "";
  const { services } = authored;
  const lines = [`app\t${app}`, `services\t${services.length === 0 ? "(none)" : services.join(", ")}`];
  if (authored.recipe !== undefined) lines.push(`recipe\t${authored.recipe}`);
  lines.push(...renderHostEventStatuses("hostEvents" in result ? (result.hostEvents ?? []) : []));
  return lines.join("\n");
};

export const renderAppConfigResult = (
  result: AppConfigResult,
  format: "json" | "yaml" | "table" = "table",
  ctx?: RenderContext,
): string => {
  if ("subcommand" in result && result.subcommand !== undefined) {
    if (result.subcommand === "describe") return renderConfigKeyDescription(result, "Landofile", ctx);
    if (result.subcommand === "get")
      return result.value === undefined
        ? ""
        : result.value !== null && typeof result.value === "object"
          ? JSON.stringify(result.value)
          : String(result.value);
    return (
      renderConfigWriteResult(
        {
          file: result.filePath,
          subcommand: result.subcommand,
          key: "key" in result ? result.key : undefined,
          changed: "changed" in result ? result.changed : undefined,
          affectedPaths: "affectedPaths" in result ? result.affectedPaths : undefined,
          dryRun: result.dryRun,
          merged: "merged" in result ? result.merged : undefined,
          editSavedLabel: "Landofile",
          value: "value" in result ? result.value : undefined,
        },
        ctx,
      ) ?? tableRender(result)
    );
  }
  if (format === "yaml" && result.source === "resolved" && "landofile" in result)
    return emitLandofileYaml({ ...Schema.encodeSync(LandofileShape)(result.landofile) });
  if ("path" in result && !("layers" in result) && !("value" in result)) return "";
  return tableRender(result);
};

export const appConfig = Effect.fn("AppConfig.run")(function* (options: AppConfigOptions = {}) {
  const subcommand = options.subcommand ?? "view";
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
    case "view": {
      const inspected = yield* appConfigView(options);
      const decoded = yield* Schema.decodeUnknownEffect(Schema.toType(AppConfigResultSchema))(inspected).pipe(
        Effect.orDie,
      );
      const result = { ...decoded, redactionTokens: inspected.redactionTokens };
      if (!("source" in result) || result.source !== "resolved" || !("landofile" in result)) return result;
      const hostEvents = yield* hostEventStatusesForPlan({
        name: result.landofile.name ?? "",
        root: (yield* findAppRoot(options.cwd)) ?? (yield* discoveryCwd()),
        services: result.landofile.services ?? {},
        primary: result.landofile.primary,
        uncertainPaths: "pendingPaths" in inspected ? inspected.pendingPaths : undefined,
        ...(result.landofile.events === undefined ? {} : { events: result.landofile.events }),
      });
      return { ...result, ...(hostEvents.length === 0 ? {} : { hostEvents }) };
    }
    default: {
      const exhaustive: never = subcommand;
      return exhaustive;
    }
  }
});
