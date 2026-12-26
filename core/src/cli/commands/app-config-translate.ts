import { dirname } from "node:path";
import {
  detectConfigTranslators,
  resolveConfigTranslators,
  runConfigTranslator,
} from "@lando/landofile/config-translate";
import { findDiscoveredLandofilePath, withConsistentRootRead } from "@lando/landofile/service";
import type { BatchOptions } from "@lando/managed-file/batch";
import { mapFailures } from "@lando/sdk/command-result";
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
import {
  type ConfigTranslateDiagnostic,
  type ConfigTranslateLayerFragment,
  type ConfigTranslateResult,
  ConfigTranslateSourceId,
} from "@lando/sdk/schema";
import { ConfigTranslatorRegistry, type ConfigTranslatorShape } from "@lando/sdk/services";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect, Option } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { invocationSnapshotBoundary } from "./app-config-migrate-write.ts";
import {
  buildDocumentSetShape,
  orderSourcePaths,
  readLando4Layers,
} from "./app-config-translate-document-set.ts";
import { encodeTranslateOutputs } from "./app-config-translate-encode.ts";
import { validateTranslatedIncludeTargets } from "./app-config-translate-includes.ts";
import { checkKeptIncludes } from "./app-config-translate-kept-includes.ts";
import { maskOutputLayouts } from "./app-config-translate-layout.ts";
import { settleLeftAloneFiles } from "./app-config-translate-left-alone.ts";
import { reservedTranslatedNameDiagnostics } from "./app-config-translate-name.ts";
import type { AppConfigTranslateResult } from "./app-config-translate-output.ts";
import { renderTranslateTargets } from "./app-config-translate-output.ts";
import { readTranslateDocuments, rejectUnreadLandofiles } from "./app-config-translate-read.ts";
import { resolveSecretsRedactor } from "./secrets-redactor";

export { CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES } from "./app-config-translate-read.ts";

import { orderTranslateDiagnostics } from "@lando/engine/planner/home-expectations";
import { selectTranslator } from "./app-config-translate-selection.ts";
import {
  discoverSourceFiles,
  parseSourceFilePath,
  rejectUndiscoveredSources,
} from "./app-config-translate-sources.ts";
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
  const explicit = yield* Effect.all((options.files ?? []).map(parseSourceFilePath));
  const snapshotBoundary = yield* invocationSnapshotBoundary(options.privateFileAccess);
  const documents = yield* withConsistentRootRead(
    appRoot,
    { readOnly: options.write !== true, snapshotBoundary },
    () =>
      Effect.gen(function* () {
        const discovered = yield* discoverSourceFiles(appRoot);
        yield* rejectUndiscoveredSources(appRoot, discovered, explicit);
        const paths = orderSourcePaths(discovered);
        const read = yield* readTranslateDocuments(appRoot, paths, explicit);
        yield* rejectUnreadLandofiles(appRoot, read);
        return read;
      }),
  ).pipe(
    mapFailures((cause) =>
      cause._tag === "ConfigTranslateError"
        ? cause
        : new ConfigTranslateError({
            message: `Translation ${cause.phase}/${cause.reason}: ${cause.path}`,
            cause: cause.cause,
            remediation: cause.remediation,
          }),
    ),
  );
  const files = documents.map((document) => String(document.sourceId));

  if (options.detect === true) {
    const matches = yield* detectConfigTranslators(resolved, {
      documents,
    });
    return {
      mode: "detect",
      inputPath,
      files,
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

  const selected = yield* selectTranslator(resolved, options.from, documents);

  const { fragments: currentLowerV4Fragments, unreadable } = yield* readLando4Layers({ appRoot, documents });
  const translate = Effect.fnUntraced(function* (selectedFiles: readonly string[] | undefined) {
    const shape = buildDocumentSetShape({ sourceIds: files, selected: selectedFiles });
    const result = yield* runConfigTranslator(selected, {
      _tag: "landofile-document-set",
      documents,
      mode: shape.mode,
      selectedSourceIds: shape.selectedSourceIds.map((sourceId) => ConfigTranslateSourceId.make(sourceId)),
      currentLowerV4Fragments,
      writableLayerIds: shape.writableLayerIds,
    });
    return { shape, result };
  });
  const { redactor } = yield* resolveSecretsRedactor({ hostEnv: (yield* CliInvocation).env });
  const { encode } = target;
  const encodeResult = (
    { outputs, expectations }: ConfigTranslateResult,
    lando4Layers: readonly ConfigTranslateLayerFragment[],
  ) =>
    encodeTranslateOutputs(
      { appRoot, inputPath },
      {
        outputs: options.write === true ? outputs : maskOutputLayouts(outputs, redactor),
        currentLowerV4Fragments: lando4Layers,
        unreadable,
        ...(expectations === undefined ? {} : { expectations }),
      },
      encode,
    );
  const {
    shape,
    result: { outputs, diagnostics: frontendDiagnostics, deletions, ...frontend },
  } =
    explicit.length > 0
      ? yield* translate(explicit.map(String))
      : yield* settleLeftAloneFiles(yield* translate(undefined), {
          appRoot,
          documents,
          lando4Layers: currentLowerV4Fragments,
          unreadable,
          translate,
          encode: (result, lando4Layers) =>
            encodeResult(result, lando4Layers).pipe(
              Effect.map((encoded) => new Map(encoded.map(({ target }) => [target.layer, target.content]))),
            ),
        });
  const encoded =
    outputs.length === 0 || frontendDiagnostics.some((diagnostic) => diagnostic.kind === "unsupported")
      ? []
      : yield* encodeResult(
          { outputs, diagnostics: frontendDiagnostics, deletions, ...frontend },
          currentLowerV4Fragments,
        );
  if (encoded.length > 0)
    yield* checkKeptIncludes({
      appRoot,
      documents,
      lando4Layers: currentLowerV4Fragments,
      converted: new Map(encoded.map(({ target }) => [target.layer, target.content])),
    });
  const encodingDiagnostics = [...frontendDiagnostics, ...encoded.flatMap((result) => result.diagnostics)];
  const includeDiagnostics = yield* validateTranslatedIncludeTargets(appRoot, outputs);
  const nameDiagnostics = yield* reservedTranslatedNameDiagnostics(appRoot, { outputs, deletions });
  // Reading a TypeScript Landofile runs it, which conversion never does. One below the outputs is refused.
  const unchecked: ConfigTranslateDiagnostic[] = (encoded.length === 0 ? [] : unreadable)
    .filter(({ file }) => file.endsWith(".ts"))
    .map(({ file }) => ({
      kind: "needs-review",
      sourceId: ConfigTranslateSourceId.make(file),
      keyPath: [],
      message: `${file} loads after the converted files, and conversion didn't run it to check them together. Check the app with: lando app:config:lint`,
    }));
  const diagnostics = orderTranslateDiagnostics(
    [...encodingDiagnostics, ...includeDiagnostics, ...nameDiagnostics, ...unchecked],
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
