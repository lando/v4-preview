import { displayVersion } from "@lando/engine/version";
import { RedactionService } from "@lando/redaction/service";
import { type CommandResultEnvelopeFormat, encodeCommandResult } from "@lando/sdk/command-result";
import { ToolingCommandUnavailableError } from "@lando/sdk/errors";
import { ValidationIssue } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import {
  CliInvocation,
  type CliInvocationContext,
  processInvocationContext,
} from "../runtime/invocation-context";
import { BUILT_IN_COMMAND_META_BY_ID } from "./built-in-command-meta";
import { HelpCommandDescriptor, HelpCommandTargetDescriptor, toolingHelpFields } from "./cli-help";
import { type ThisAppHelpRow, commonRows, moreRows } from "./cold-help";
import { type CommandCatalog, type CommandView, buildCommandCatalog } from "./command-catalog";
import { emitResultLine } from "./compiled-runtime";
import { publishCommandDiagnostic, publishDiagnosticSummary } from "./diagnostic-report";
import { type HelpPage, redactHelpPage } from "./help-page";
import type { PluginCommandListing } from "./plugin-command-catalog";
import { PluginMetadata } from "./plugin-command-diagnostic";
import { DEFAULT_RENDERER_MODE, type RendererMode } from "./renderer-selection";
import type { ToolingAvailability } from "./tooling-availability";
import { type ToolingMetadataStatus, toolingMetadataNotice } from "./tooling-cache-status";
import { spellingsRoutedWithoutIndex } from "./tooling-route";

const HELP_CATALOG_COMMAND = "cli:help" as const;

export const helpRedactor = Effect.gen(function* () {
  const service = yield* RedactionService;
  return yield* service.forProfile("secrets", { sourceEnv: (yield* CliInvocation).env });
}).pipe(Effect.provide(RedactionService.layer));

/** Redact a page that carries author text, adding why this app's tooling is missing from it. */
export const redactedHelpPage = (
  page: HelpPage,
  context?: CliInvocationContext,
  metadata?: ToolingMetadataStatus,
): Promise<HelpPage> => {
  const effect = Effect.map(helpRedactor, (redactor): HelpPage => {
    const redacted = redactHelpPage(page, redactor.redactString);
    // The first line only separates the notice from what precedes it.
    const [, ...notice] =
      metadata === undefined ? [] : toolingMetadataNotice(metadata, redactor.redactString);
    return notice.length === 0
      ? redacted
      : { ...redacted, notices: [...(redacted.notices ?? []), notice.join("\n")] };
  });
  return Effect.runPromise(
    context === undefined ? effect : effect.pipe(Effect.provideService(CliInvocation, context)),
  );
};

const HelpCatalogRow = HelpCommandDescriptor;

const RebuildFailureSummary = Schema.Struct({
  _tag: Schema.String,
  message: Schema.String,
  issues: Schema.optionalKey(Schema.Array(ValidationIssue)),
});

export const HelpCatalogResult = Schema.Struct({
  version: Schema.String,
  platform: Schema.String,
  arch: Schema.String,
  pluginMetadata: PluginMetadata,
  toolingMetadata: Schema.Union([
    Schema.Struct({ status: Schema.Literals(["fresh", "not-app"]) }),
    Schema.Struct({
      status: Schema.Literal("unavailable"),
      reason: ToolingCommandUnavailableError.fields.reason,
      staleReason: ToolingCommandUnavailableError.fields.staleReason,
      sourcePath: ToolingCommandUnavailableError.fields.sourcePath,
      remediation: ToolingCommandUnavailableError.fields.remediation,
    }),
    Schema.Struct({
      status: Schema.Literal("unavailable"),
      reason: Schema.Literal("rebuild-failed"),
      sourcePath: Schema.optional(Schema.String),
      remediation: Schema.String,
      error: Schema.Struct({
        ...RebuildFailureSummary.fields,
        failures: Schema.optionalKey(Schema.Array(RebuildFailureSummary)),
      }),
    }),
  ]),
  sections: Schema.Struct({
    common: Schema.Array(HelpCatalogRow),
    thisApp: Schema.Array(HelpCatalogRow),
    more: Schema.Array(HelpCatalogRow),
  }),
  all: Schema.Array(HelpCatalogRow),
});

export type HelpCatalogResult = typeof HelpCatalogResult.Type;
type HelpCatalogRow = typeof HelpCatalogRow.Type;

export const HelpTargetResult = Schema.Struct({
  version: Schema.String,
  platform: Schema.String,
  arch: Schema.String,
  target: HelpCommandTargetDescriptor,
});

type HelpTarget = typeof HelpTargetResult.Type.target;

export const publishHelpDescriptor = <
  A extends HelpCatalogResult["all"][number] | typeof HelpCommandTargetDescriptor.Type,
>(
  descriptor: A,
  redactor: Pick<Redactor, "redactString">,
): A => {
  switch (descriptor.source) {
    case "built-in":
      return descriptor;
    case "plugin":
      return {
        ...descriptor,
        ...(descriptor.loadError === undefined
          ? {}
          : { loadError: publishDiagnosticSummary(descriptor.loadError, redactor) }),
      };
    case "tooling":
      return {
        ...descriptor,
        ...(descriptor.loadError === undefined
          ? {}
          : { loadError: publishCommandDiagnostic(descriptor.loadError, redactor) }),
      };
    default:
      return descriptor satisfies never;
  }
};

export const publishHelpCatalog = (
  catalog: HelpCatalogResult,
  redactor: Pick<Redactor, "redactString">,
): HelpCatalogResult => {
  const metadata = catalog.pluginMetadata;
  const tooling = catalog.toolingMetadata;
  const rows = (entries: HelpCatalogResult["all"]) =>
    entries.map((entry) => publishHelpDescriptor(entry, redactor));
  return {
    ...catalog,
    pluginMetadata:
      metadata.status === "unavailable"
        ? publishDiagnosticSummary(metadata, redactor)
        : {
            ...metadata,
            ...(metadata.diagnostics === undefined
              ? {}
              : {
                  diagnostics: metadata.diagnostics.map((entry) => publishDiagnosticSummary(entry, redactor)),
                }),
          },
    toolingMetadata:
      tooling.status === "unavailable"
        ? {
            ...tooling,
            remediation: publishDiagnosticSummary({ message: tooling.remediation }, redactor).message,
            ...(tooling.reason === "rebuild-failed"
              ? { error: publishDiagnosticSummary(tooling.error, redactor) }
              : {}),
          }
        : tooling,
    sections: {
      common: rows(catalog.sections.common),
      thisApp: rows(catalog.sections.thisApp),
      more: rows(catalog.sections.more),
    },
    all: rows(catalog.all),
  };
};

const listedAvailability = (availability: ToolingAvailability): boolean => {
  switch (availability._tag) {
    case "Ready":
    case "Unavailable":
      return true;
    case "Disabled":
      return false;
    default:
      return availability satisfies never;
  }
};

type ToolingHelpRow = ThisAppHelpRow<ToolingAvailability>;

/** Rows for a catalog's own tooling: each by a spelling that reaches it, or marked shadowed. */
const toolingRows = (catalog: CommandCatalog): readonly ToolingHelpRow[] => [
  ...catalog.entries.flatMap((entry): ToolingHelpRow[] =>
    entry.source !== "tooling" || entry.hidden || !listedAvailability(entry.availability)
      ? []
      : [
          {
            canonicalId: entry.id,
            primary: entry.primary,
            extras: entry.extras,
            summary: entry.summary,
            availability: entry.availability,
          },
        ],
  ),
  ...catalog.shadowed.flatMap((entry): ToolingHelpRow[] =>
    entry.hidden || !listedAvailability(entry.availability)
      ? []
      : [
          {
            canonicalId: entry.id,
            primary: entry.id,
            extras: [],
            summary: entry.summary,
            availability: entry.availability,
            shadowedBy: entry.shadowedBy.id,
          },
        ],
  ),
];

export const thisAppHelpRows = (
  view: CommandView,
  plugins: PluginCommandListing["rows"] = [],
): readonly ToolingHelpRow[] =>
  toolingRows(buildCommandCatalog(plugins, view)).toSorted(
    (left, right) =>
      left.primary.localeCompare(right.primary) || left.canonicalId.localeCompare(right.canonicalId),
  );

const toCatalogRow = (
  row: ThisAppHelpRow<ToolingAvailability>,
  source: "built-in" | "tooling",
): HelpCatalogRow => ({
  typeable: row.primary,
  extras: [...row.extras],
  canonicalId: row.canonicalId,
  summary: row.summary,
  source,
  ...(row.availability === undefined ? {} : toolingHelpFields(row.availability)),
  ...(row.availability?._tag === "Ready" && row.availability.destructive === true
    ? { destructive: true }
    : {}),
  ...(row.shadowedBy === undefined ? {} : { shadowedBy: row.shadowedBy }),
});

const byTypeable = (left: HelpCatalogRow, right: HelpCatalogRow): number =>
  left.typeable.localeCompare(right.typeable) || left.canonicalId.localeCompare(right.canonicalId);

/** Without `metadata`, a missing `view` reads as outside an app and a present one as a fresh index. */
export const buildHelpCatalog = (
  view?: CommandView | null,
  metadata?: ToolingMetadataStatus,
  plugins?: PluginCommandListing,
): HelpCatalogResult => {
  const common = commonRows(view?.policy).map((row) => ({
    typeable: row.primary,
    extras: [...row.extras],
    canonicalId: row.canonicalId,
    summary: row.summary,
    source: "built-in" as const,
    ...(BUILT_IN_COMMAND_META_BY_ID[row.canonicalId]?.destructive === undefined ? {} : { destructive: true }),
  }));
  const catalog = buildCommandCatalog(plugins?.rows ?? [], view);
  const tooling = toolingRows(catalog).map((row) => toCatalogRow(row, "tooling"));
  const more = moreRows(plugins?.topics).map((row) => ({
    typeable: row.token,
    extras: [],
    canonicalId: row.token,
    summary: row.summary,
    source: "built-in" as const,
  }));
  return {
    version: displayVersion(),
    platform: process.platform,
    arch: process.arch,
    toolingMetadata: metadata ?? { status: view == null ? "not-app" : "fresh" },
    pluginMetadata: plugins?.metadata ?? { status: "available" },
    sections: { common, thisApp: tooling.toSorted(byTypeable), more },
    all: [
      ...catalog.entries.flatMap((entry): HelpCatalogRow[] => {
        if (entry.hidden || entry.source === "tooling") return [];
        const row = {
          canonicalId: entry.id,
          typeable: entry.primary,
          extras: entry.extras,
          summary: entry.summary,
          ...(entry.destructive === undefined ? {} : { destructive: entry.destructive }),
        };
        if (entry.plugin !== undefined) {
          const [typeable, ...extras] = spellingsRoutedWithoutIndex(
            [entry.primary, ...entry.extras],
            metadata,
            plugins?.rows ?? [],
            view?.policy,
          );
          if (typeable === undefined) return [];
          return [
            {
              ...row,
              typeable,
              extras,
              source: "plugin",
              plugin: entry.plugin.pluginName,
              provenance: entry.plugin.source,
              implementation: entry.plugin.spec === undefined ? "discovered" : "validated",
              ...(entry.plugin.loadError === undefined ? {} : { loadError: entry.plugin.loadError }),
            },
          ];
        }
        return [{ ...row, source: "built-in" }];
      }),
      ...tooling,
    ].toSorted(byTypeable),
  };
};

export const printHelpCatalogJson = (
  view?: CommandView | null,
  format: CommandResultEnvelopeFormat = "json",
  metadata?: ToolingMetadataStatus,
  plugins?: PluginCommandListing,
  context: CliInvocationContext = processInvocationContext(),
  rendererMode: RendererMode = DEFAULT_RENDERER_MODE,
): Promise<void> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const redactor = yield* helpRedactor;
      const line = yield* encodeCommandResult({
        command: HELP_CATALOG_COMMAND,
        resultSchema: HelpCatalogResult,
        outcome: {
          _tag: "success",
          value: publishHelpCatalog(buildHelpCatalog(view, metadata, plugins), redactor),
        },
        redactor,
        format,
      });
      yield* Effect.promise(() => emitResultLine(line, context, rendererMode));
    }).pipe(Effect.provideService(CliInvocation, context)),
  );

export const printMachineHelpTarget = (
  target: HelpTarget,
  format: CommandResultEnvelopeFormat,
  context: CliInvocationContext = processInvocationContext(),
  rendererMode: RendererMode = DEFAULT_RENDERER_MODE,
): Promise<void> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const redactor = yield* helpRedactor;
      const line = yield* encodeCommandResult({
        command: HELP_CATALOG_COMMAND,
        resultSchema: HelpTargetResult,
        outcome: {
          _tag: "success",
          value: {
            version: displayVersion(),
            platform: process.platform,
            arch: process.arch,
            target: publishHelpDescriptor(target, redactor),
          },
        },
        redactor,
        format,
      });
      yield* Effect.promise(() => emitResultLine(line, context, rendererMode));
    }).pipe(Effect.provideService(CliInvocation, context)),
  );
