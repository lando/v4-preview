import { dirname } from "node:path";
import { orderTranslateDiagnostics } from "@lando/engine/planner/home-expectations";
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
import {
  type ConfigTranslateDiagnostic,
  type ConfigTranslateResult,
  ConfigTranslateSourceId,
} from "@lando/sdk/schema";
import { ConfigTranslatorRegistry, type ConfigTranslatorShape } from "@lando/sdk/services";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect, Option } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { buildDocumentSetShape, readLando4Layers } from "./app-config-translate-document-set.ts";
import { encodeTranslateOutputs } from "./app-config-translate-encode.ts";
import { validateTranslatedIncludeTargets } from "./app-config-translate-includes.ts";
import { checkKeptIncludes } from "./app-config-translate-kept-includes.ts";
import { maskOutputLayouts } from "./app-config-translate-layout.ts";
import { lintTranslation } from "./app-config-translate-lint.ts";
import { reservedTranslatedNameDiagnostics } from "./app-config-translate-name.ts";
import type { AppConfigTranslateResult } from "./app-config-translate-output.ts";
import { renderTranslateTargets } from "./app-config-translate-output.ts";
import { reviewPhpExtensions } from "./app-config-translate-php.ts";
import { captureTranslateSources } from "./app-config-translate-read.ts";
import { selectTranslator } from "./app-config-translate-selection.ts";
import { writeTranslateTargets } from "./app-config-translate-write.ts";
import { resolveSecretsRedactor } from "./secrets-redactor";

export type { AppConfigTranslateFormat, AppConfigTranslateResult } from "./app-config-translate-output.ts";
export {
  AppConfigTranslateResultSchema,
  renderConfigTranslateResult,
} from "./app-config-translate-output.ts";
export { CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES } from "./app-config-translate-read.ts";

export interface AppConfigTranslateOptions {
  readonly cwd?: string;
  readonly write?: boolean;
  readonly list?: boolean;
  readonly detect?: boolean;
  readonly restorePhpExtensions?: boolean;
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
  const restorePhpExtensions = options.restorePhpExtensions === true;
  const targetId = options.to ?? "lando4";
  if (restorePhpExtensions && (options.list === true || options.detect === true || targetId !== "lando4"))
    return yield* Effect.fail(
      new ConfigTranslateError({
        message: "--restore-php-extensions requires a Lando 3 to Lando 4 conversion.",
        remediation: "Omit --restore-php-extensions or translate with --from lando3 --to lando4.",
      }),
    );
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
  if (restorePhpExtensions && selected.id !== "lando3")
    return yield* Effect.fail(
      new ConfigTranslateError({
        message: `--restore-php-extensions requires the lando3 source translator; selected "${selected.id}".`,
        remediation: "Omit --restore-php-extensions or use --from lando3 for Lando 3 source files.",
      }),
    );
  const documents =
    selected.id === "lando3" && composer?._tag === "omit"
      ? captured.filter((document) => document !== composer.document)
      : captured;
  const files = documents.map((document) => String(document.sourceId));

  const { fragments: currentLowerV4Fragments, unreadable } = yield* readLando4Layers({ appRoot, documents });
  const typescriptLayer = restorePhpExtensions
    ? unreadable.find(({ file }) => file.endsWith(".ts"))
    : undefined;
  if (typescriptLayer !== undefined)
    return yield* Effect.fail(
      new ConfigTranslateError({
        message: `Cannot restore PHP extensions with ${typescriptLayer.file} present because conversion cannot verify PHP service ownership without running it.`,
        remediation: "Omit --restore-php-extensions and review PHP extensions manually after conversion.",
      }),
    );
  const translate = Effect.fnUntraced(function* (selectedFiles: readonly string[] | undefined) {
    const shape = buildDocumentSetShape({ sourceIds: files, selected: selectedFiles });
    const result = yield* runConfigTranslator(selected, {
      _tag: "landofile-document-set",
      documents,
      mode: shape.mode,
      selectedSourceIds: shape.selectedSourceIds.map((sourceId) => ConfigTranslateSourceId.make(sourceId)),
      currentLowerV4Fragments,
      writableLayerIds: shape.writableLayerIds,
      ...(restorePhpExtensions ? { restorePhpExtensions: true } : {}),
    });
    return { shape, result };
  });
  const { redactor } = yield* resolveSecretsRedactor({ hostEnv: (yield* CliInvocation).env });
  const { encode } = target;
  const encodeResult = ({ outputs, expectations }: ConfigTranslateResult) =>
    encodeTranslateOutputs(
      { appRoot, inputPath },
      {
        outputs: options.write === true ? outputs : maskOutputLayouts(outputs, redactor),
        currentLowerV4Fragments,
        unreadable,
        ...(expectations === undefined ? {} : { expectations }),
      },
      encode,
    );
  const { shape, result } = yield* lintTranslation(
    yield* translate(explicit.length > 0 ? explicit.map(String) : undefined),
    {
      appRoot,
      documents,
      lando4Layers: currentLowerV4Fragments,
      unreadable,
      plainCommand: `lando app:config:translate --from ${selected.id}${restorePhpExtensions ? " --restore-php-extensions" : ""} --write`,
      translate,
      encode: (candidate) =>
        encodeResult(candidate).pipe(
          Effect.map((encoded) => new Map(encoded.map(({ target }) => [target.layer, target.content]))),
        ),
    },
  );
  const { outputs, diagnostics: frontendDiagnostics, deletions } = result;
  const isBlocked = frontendDiagnostics.some((diagnostic) => diagnostic.kind === "unsupported");
  const encoded = outputs.length === 0 || isBlocked ? [] : yield* encodeResult(result);
  if (!isBlocked && outputs.length + deletions.length > 0)
    yield* checkKeptIncludes({
      appRoot,
      documents,
      lando4Layers: currentLowerV4Fragments,
      converted: new Map(encoded.map(({ target }) => [target.layer, target.content])),
      deletions,
    });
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
