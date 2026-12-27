/**
 * Lint the app a conversion gives, from memory.
 *
 * A file can be valid Lando 4 by itself and still mean something else beside the files it loads with. Only
 * lint sees that, so it decides about a file that a translator leaves alone: the file stays when the app
 * passes with it, and converts when that is what makes the app pass. An app that still does not pass gets a
 * note, not a refusal, because a file nobody converts can have an error of its own.
 */
import { relative } from "node:path";
import { appConfigLint } from "@lando/engine/operations/app-config-lint";
import { LANDOFILE_LAYER_POSITIONS } from "@lando/landofile/layers";
import {
  type ConfigLintResult,
  type ConfigTranslateDiagnostic,
  type ConfigTranslateDocument,
  type ConfigTranslateLayerFragment,
  type ConfigTranslateResult,
  ConfigTranslateSourceId,
  type LandofileLayer,
} from "@lando/sdk/schema";
import { FileSystem, PluginRegistry } from "@lando/sdk/services";
import { Effect, Option, Result } from "effect";
import type { DocumentSetShape, UnreadableLayer } from "./app-config-translate-document-set.ts";
import { describeFailure } from "./app-config-translate-encode.ts";

export interface Translation {
  readonly shape: DocumentSetShape;
  readonly result: ConfigTranslateResult;
}

const sourceOf = (document: ConfigTranslateDocument): string => String(document.path ?? document.sourceId);
/** The layer whose file this is. The documents are every YAML and JSON file of the app, so most have none. */
const layerOf = (document: ConfigTranslateDocument): LandofileLayer | undefined =>
  LANDOFILE_LAYER_POSITIONS.find(({ basename }) => sourceOf(document) === `${basename}.yml`)?.layer;

const isBlocked = ({ result }: Translation): boolean =>
  result.diagnostics.some(({ kind }) => kind === "unsupported");

const isConverted = ({ result }: Translation, document: ConfigTranslateDocument): boolean =>
  result.outputs.some(({ targetLayer }) => targetLayer === layerOf(document)) ||
  result.deletions.some(({ sourceId }) => sourceId === document.sourceId);

const withDiagnostics = (
  { shape, result }: Translation,
  diagnostics: readonly ConfigTranslateDiagnostic[],
): Translation => ({ shape, result: { ...result, diagnostics } });

/** What lint finds first in the app, at the setting it is about. */
const lintNote = (
  { file, violations }: ConfigLintResult,
  args: {
    readonly appRoot: string;
    /** The files that a `--file` run leaves alone. */
    readonly unnamed: readonly string[];
    readonly plainCommand: string;
  },
): ConfigTranslateDiagnostic => {
  const errors = violations.filter(({ severity }) => severity === "error");
  const source = errors[0]?.source;
  const located = source !== undefined && "file" in source ? source : undefined;
  const name = relative(args.appRoot, located?.file ?? file).replaceAll("\\", "/");
  const more = errors.length - 1;
  return {
    kind: "needs-review",
    sourceId: ConfigTranslateSourceId.make(name),
    keyPath: [...(located?.path ?? errors[0]?.path ?? [])],
    message: `The app doesn't pass lint: ${errors[0]?.message}${more > 0 ? ` There ${more === 1 ? "is 1 more error" : `are ${more} more errors`}.` : ""}`,
    remediation: `To see everything lint finds in the converted app, run: lando app:config:lint${
      args.unnamed.includes(name)
        ? `. If ${name} is a Lando 3 file, convert it too, with: ${args.plainCommand}`
        : ""
    }`,
  };
};

/** Lint could not run, for example because Lando can't read what it saved about the app. */
const unlintedNote = (document: ConfigTranslateDocument, cause: unknown): ConfigTranslateDiagnostic => ({
  kind: "needs-review",
  sourceId: document.sourceId,
  keyPath: [],
  message: `Conversion couldn't lint the converted app. ${describeFailure(cause)}`,
  remediation: "To see what to fix, and to lint the app after that, run: lando app:config:lint",
});

export const lintTranslation = Effect.fnUntraced(function* (
  initial: Translation,
  args: {
    readonly appRoot: string;
    readonly documents: readonly ConfigTranslateDocument[];
    readonly lando4Layers: readonly ConfigTranslateLayerFragment[];
    readonly unreadable: readonly UnreadableLayer[];
    /** The command that converts every file that needs it. */
    readonly plainCommand: string;
    readonly translate: (selected: readonly string[]) => Effect.Effect<Translation, unknown>;
    /** The text of each converted layer. */
    readonly encode: (
      result: ConfigTranslateResult,
    ) => Effect.Effect<ReadonlyMap<LandofileLayer, string>, unknown>;
  },
): Effect.fn.Return<Translation, never> {
  const { appRoot, documents, lando4Layers } = args;
  const registry = yield* Effect.serviceOption(PluginRegistry);
  // Lint reads the service types and the project's files.
  if (Option.isNone(registry) || Option.isNone(yield* Effect.serviceOption(FileSystem))) return initial;
  // Linting an app with a TypeScript Landofile runs it, which conversion never does.
  if (isBlocked(initial) || args.unreadable.some(({ file }) => file.endsWith(".ts"))) return initial;

  const isLando4 = (document: ConfigTranslateDocument) =>
    lando4Layers.some(({ layerId }) => layerId === layerOf(document));
  const converted = documents.filter((document) => isConverted(initial, document));
  const kept = documents.filter(
    (document) => layerOf(document) !== undefined && !converted.includes(document),
  );
  // The app loads once every file is converted, and the translator says so.
  if (!kept.every(isLando4)) return initial;

  const lint = Effect.fnUntraced(
    function* (candidate: Translation) {
      const layers = new Map(
        candidate.result.outputs.length === 0 ? [] : yield* args.encode(candidate.result),
      );
      const decoder = new TextDecoder();
      for (const document of documents) {
        const layer = layerOf(document);
        if (layer !== undefined && !isConverted(candidate, document))
          layers.set(layer, decoder.decode(document.bytes));
      }
      return yield* appConfigLint({ cwd: appRoot, layers });
    },
    Effect.provideService(PluginRegistry, registry.value),
    Effect.result,
  );
  const translateWith = (files: readonly ConfigTranslateDocument[]) =>
    args.translate([...converted, ...files].map(sourceOf)).pipe(Effect.option);

  // Only a plain run may convert a file that nobody named. One can need another below it to convert too.
  const isPlain = initial.shape.mode === "full";
  const convertible: ConfigTranslateDocument[] = [];
  const blocked: ConfigTranslateDocument[] = [];
  for (const file of isPlain ? kept : []) {
    const trial = yield* translateWith([...convertible, file]);
    if (Option.isNone(trial)) continue;
    if (isBlocked(trial.value)) blocked.push(file);
    else if (isConverted(trial.value, file)) convertible.push(file);
  }
  if (converted.length + convertible.length + blocked.length === 0) return initial;

  // The notes of the translator about files that stay. One names the command that converts the file.
  const notesOn = (files: readonly ConfigTranslateDocument[]) =>
    initial.result.diagnostics.filter(
      ({ keyPath, sourceId }) =>
        keyPath.length === 0 && files.some((document) => document.sourceId === sourceId),
    );
  const misleading = notesOn(blocked);
  const notes = initial.result.diagnostics.filter((note) => !misleading.includes(note));
  const checked = yield* lint(initial);
  if (Result.isSuccess(checked) && checked.success.valid) return withDiagnostics(initial, notes);

  /** The conversion that also takes these files, when the app passes lint with it. */
  const passing = Effect.fnUntraced(function* (files: readonly ConfigTranslateDocument[]) {
    const candidate = Option.filter(yield* translateWith(files), (translation) => !isBlocked(translation));
    if (Option.isNone(candidate)) return undefined;
    const result = yield* lint(candidate.value);
    return Result.isSuccess(result) && result.success.valid ? candidate.value : undefined;
  });
  let selected: readonly ConfigTranslateDocument[] = convertible;
  let settled = selected.length === 0 ? undefined : yield* passing(selected);
  if (settled !== undefined) {
    // Every file that does not have to convert stays as it is.
    for (const file of convertible) {
      const others = selected.filter((other) => other !== file);
      const without = others.length === 0 ? undefined : yield* passing(others);
      if (without === undefined) continue;
      selected = others;
      settled = without;
    }
    const stays = convertible.filter((file) => !selected.includes(file));
    return withDiagnostics(settled, [...notesOn(stays), ...settled.result.diagnostics]);
  }
  const [about] = [...converted, ...kept];
  if (Result.isFailure(checked))
    return withDiagnostics(initial, [
      ...notes,
      ...(about === undefined ? [] : [unlintedNote(about, checked.failure)]),
    ]);
  return withDiagnostics(initial, [
    ...notes,
    lintNote(checked.success, {
      appRoot,
      unnamed: isPlain ? [] : kept.map(sourceOf),
      plainCommand: args.plainCommand,
    }),
  ]);
});
