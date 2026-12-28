import { dirname } from "node:path";
import {
  detectConfigTranslators,
  resolveConfigTranslators,
  runConfigTranslator,
} from "@lando/landofile/config-translate";
import { findDiscoveredLandofilePath } from "@lando/landofile/service";
import type { BatchOptions } from "@lando/managed-file/batch";
import {
  type ConfigError,
  ConfigTranslateError,
  ConfigTranslateNoTranslatorsError,
  type ConfigTranslatorConflictError,
  type LandofileFormConflictError,
  type LandofileNotFoundError,
  type LandofileParseError,
  type NotImplementedError,
  type PluginDescriptorMismatchError,
  type PluginLoadError,
} from "@lando/sdk/errors";
import { type ConfigTranslateDiagnostic, ConfigTranslateSourceId } from "@lando/sdk/schema";
import { ConfigTranslatorRegistry, type ConfigTranslatorShape } from "@lando/sdk/services";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect, Option } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { buildDocumentSetShape, lowerV4LayerFragments } from "./app-config-translate-document-set.ts";
import { encodeTranslateOutputs } from "./app-config-translate-encode.ts";
import { validateTranslatedIncludeTargets } from "./app-config-translate-includes.ts";
import { maskOutputLayouts } from "./app-config-translate-layout.ts";
import { reservedTranslatedNameDiagnostics } from "./app-config-translate-name.ts";
import type { AppConfigTranslateResult } from "./app-config-translate-output.ts";
import { renderTranslateTargets } from "./app-config-translate-output.ts";
import { reviewPhpExtensions } from "./app-config-translate-php.ts";
import { captureTranslateSources } from "./app-config-translate-read.ts";
import { resolveSecretsRedactor } from "./secrets-redactor";

export { CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES } from "./app-config-translate-read.ts";

import { orderTranslateDiagnostics } from "@lando/engine/planner/home-expectations";
import { selectTranslator } from "./app-config-translate-selection.ts";
import { writeTranslateTargets } from "./app-config-translate-write.ts";

export type { AppConfigTranslateFormat, AppConfigTranslateResult } from "./app-config-translate-output.ts";
export {
  AppConfigTranslateResultSchema,
  renderConfigTranslateResult,
} from "./app-config-translate-output.ts";

export interface AppConfigTranslateOptions {
  readonly cwd?: string;
  readonly write?: boolean;
  readonly list?: boolean;
  readonly detect?: boolean;
  readonly from?: string;
  readonly to?: string;
  readonly files?: ReadonlyArray<string>;
  /**
   * Explicit translator set. When omitted, translators come from the
   * `ConfigTranslatorRegistry` of the surrounding `plugins` bootstrap tier;
   * without either, the operation reports no registered translators.
   */
  readonly translators?: ReadonlyArray<ConfigTranslatorShape>;
  readonly privateFileAccess?: PrivateFileAccess;
  readonly transactionCheckpoint?: BatchOptions["checkpoint"];
  /** CLI-only presentation hook; the tagged failure and machine payload stay unchanged. */
  readonly onWriteBlocked?: (diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>) => Effect.Effect<void>;
}

export type AppConfigTranslateError =
  | LandofileNotFoundError
  | ConfigError
  | LandofileFormConflictError
  | LandofileParseError
  | NotImplementedError
  | ConfigTranslateNoTranslatorsError
  | ConfigTranslateError
  | ConfigTranslatorConflictError
  | PluginDescriptorMismatchError
  | PluginLoadError;

/**
 * Registered translators, loaded lazily by the registry only for this explicit
 * conversion request. An absent registry (a host running below the `plugins`
 * tier) yields no translators rather than a bootstrap failure.
 */
const registeredTranslators: Effect.Effect<
  ReadonlyArray<ConfigTranslatorShape>,
  ConfigTranslatorConflictError | PluginDescriptorMismatchError | PluginLoadError
> = Effect.serviceOption(ConfigTranslatorRegistry).pipe(
  Effect.flatMap((registry) => (Option.isSome(registry) ? registry.value.list : Effect.succeed([]))),
);

export const appConfigTranslate = Effect.fn("AppConfigTranslate.translate")(function* (
  options: AppConfigTranslateOptions = {},
): Effect.fn.Return<AppConfigTranslateResult, AppConfigTranslateError, never> {
  const resolved = yield* resolveConfigTranslators(options.translators ?? (yield* registeredTranslators));

  if (options.list === true) {
    return {
      mode: "list",
      translators: resolved.map((translator) => ({
        id: translator.id,
        summary: translator.summary,
        inputKinds: [...translator.inputKinds],
      })),
    };
  }

  const { filePath: inputPath } = yield* findDiscoveredLandofilePath(options.cwd);

  if (resolved.length === 0) {
    return yield* Effect.fail(
      new ConfigTranslateNoTranslatorsError({
        message: "No config translators are registered, so there is nothing to translate.",
        remediation:
          "Install a config-translator plugin with `lando plugin:add <translator-plugin>`, then re-run `lando app:config:translate`.",
      }),
    );
  }

  const appRoot = dirname(inputPath);
  const { from } = options;
  const lando3Review =
    options.detect !== true &&
    (from === "lando3" || (from === undefined && resolved.some((translator) => translator.id === "lando3")));
  const {
    documents: captured,
    composer,
    explicit,
    canonicalOnly,
  } = yield* captureTranslateSources(appRoot, {
    files: options.files ?? [],
    readOnly: options.write !== true,
    privateFileAccess: options.privateFileAccess,
    composer: lando3Review ? (from ?? "auto") : "default",
  });
  if (options.detect === true) {
    const matches = yield* detectConfigTranslators(resolved, {
      documents: captured,
    });
    return {
      mode: "detect",
      inputPath,
      files: captured.map((document) => String(document.sourceId)),
      matches,
    };
  }

  const targetId = options.to ?? "lando4";
  const target = resolved.find((translator) => translator.id === targetId);
  if (target?.encode === undefined)
    return yield* Effect.fail(
      new ConfigTranslateError({
        message: `Invalid --to target "${targetId}": an encoder is required.`,
        remediation: `Choose --to from: ${resolved
          .filter((translator) => translator.encode !== undefined)
          .map((translator) => translator.id)
          .join(", ")}.`,
      }),
    );

  // An unreadable Composer document is optional only for Lando 3, not for another detected translator.
  const composerError = composer?._tag === "failed" ? composer.error : undefined;
  const selected = yield* selectTranslator(resolved, from, captured).pipe(
    Effect.catch((error) => Effect.fail(composerError ?? error)),
  );
  if (composerError !== undefined && selected.id !== "lando3") return yield* Effect.fail(composerError);
  const documents =
    selected.id === "lando3" && composer?._tag === "omit"
      ? captured.filter((document) => document !== composer.document)
      : captured;
  const files = documents.map((document) => String(document.sourceId));

  const shape = buildDocumentSetShape({
    sourceIds: files,
    selected: explicit.length === 0 ? undefined : explicit.map(String),
  });
  const currentLowerV4Fragments =
    shape.mode === "single-layer"
      ? yield* lowerV4LayerFragments({
          appRoot,
          selectedSourceIds: shape.selectedSourceIds,
          documents,
        })
      : [];
  const {
    outputs,
    diagnostics: frontendDiagnostics,
    deletions,
    expectations,
  } = yield* runConfigTranslator(selected, {
    _tag: "landofile-document-set",
    documents,
    mode: shape.mode,
    selectedSourceIds: shape.selectedSourceIds.map((sourceId) => ConfigTranslateSourceId.make(sourceId)),
    currentLowerV4Fragments,
    writableLayerIds: shape.writableLayerIds,
  });

  const { redactor } = yield* resolveSecretsRedactor({ hostEnv: (yield* CliInvocation).env });
  const encoded = frontendDiagnostics.some((diagnostic) => diagnostic.kind === "unsupported")
    ? []
    : yield* encodeTranslateOutputs(
        { appRoot, inputPath },
        {
          outputs: options.write === true ? outputs : maskOutputLayouts(outputs, redactor),
          currentLowerV4Fragments,
          ...(expectations === undefined ? {} : { expectations }),
        },
        target.encode,
      );
  const reviewedDiagnostics =
    selected.id === "lando3"
      ? reviewPhpExtensions(frontendDiagnostics, {
          composer: composer?._tag === "regular" ? composer.document : undefined,
          allowAppend: canonicalOnly && targetId === "lando4",
        })
      : frontendDiagnostics;
  const encodingDiagnostics = [...reviewedDiagnostics, ...encoded.flatMap((result) => result.diagnostics)];
  const includeDiagnostics = yield* validateTranslatedIncludeTargets(appRoot, outputs);
  const nameDiagnostics = yield* reservedTranslatedNameDiagnostics(appRoot, { outputs, deletions });
  const diagnostics = orderTranslateDiagnostics(
    [...encodingDiagnostics, ...includeDiagnostics, ...nameDiagnostics],
    files,
  ).map((diagnostic) => ({
    ...diagnostic,
    message: redactor.redactString(diagnostic.message),
    ...(diagnostic.remediation === undefined
      ? {}
      : { remediation: redactor.redactString(diagnostic.remediation) }),
  }));
  const targets = encodingDiagnostics.some((diagnostic) => diagnostic.kind === "unsupported")
    ? []
    : encoded.map((result) => result.target);
  const canonicalYaml = renderTranslateTargets(targets);

  const preview = {
    mode: "preview" as const,
    inputPath,
    translator: selected.id,
    target: targetId,
    targets,
    files,
    content: canonicalYaml,
    diagnostics,
    deletions,
  };
  if (options.write !== true) return preview;
  if (options.privateFileAccess === undefined) {
    return yield* Effect.fail(
      new ConfigTranslateError({
        message: "Private file access is unavailable for translated configuration writes.",
        remediation: "Run the translation through the Lando runtime.",
      }),
    );
  }
  return yield* writeTranslateTargets({
    appRoot,
    preview,
    shape,
    documents,
    privateFileAccess: options.privateFileAccess,
    transactionCheckpoint: options.transactionCheckpoint,
    ...(options.onWriteBlocked === undefined ? {} : { onWriteBlocked: options.onWriteBlocked }),
  });
});
