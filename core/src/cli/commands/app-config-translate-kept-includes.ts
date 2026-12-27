import { basename, relative } from "node:path";
import { landofileLayerPaths } from "@lando/landofile/layers";
import { checkLocalIncludes } from "@lando/landofile/root-compile";
import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError, LandofileIncludeError, LandofileValidationError } from "@lando/sdk/errors";
import {
  type ConfigTranslateDeletion,
  type ConfigTranslateDocument,
  type ConfigTranslateLayerFragment,
  type LandofileLayer,
  LandofileOverrideWire,
} from "@lando/sdk/schema";
import { Effect, Predicate, Schema } from "effect";
import { describeFailure } from "./app-config-translate-encode.ts";

const isOverrideWire = Schema.is(LandofileOverrideWire(Schema.Unknown));

const hasIncludes = ({ fragment }: ConfigTranslateLayerFragment): boolean =>
  ["include", "includes", "toolingIncludes"].some((key) => {
    const authored: unknown = Object.entries(fragment).find(([name]) => name === key)?.[1];
    const value: unknown = isOverrideWire(authored) ? authored.value : authored;
    return Predicate.isObjectOrArray(value) && Object.keys(value).length > 0;
  });

/**
 * Read the local files that the kept Lando 4 files include, beside the converted ones, as the loader does.
 * Nothing is fetched or written, so remote and user includes are not checked.
 */
export const checkKeptIncludes = Effect.fnUntraced(function* (args: {
  readonly appRoot: string;
  readonly documents: readonly ConfigTranslateDocument[];
  readonly lando4Layers: readonly ConfigTranslateLayerFragment[];
  readonly converted: ReadonlyMap<LandofileLayer, string>;
  readonly deletions: readonly ConfigTranslateDeletion[];
}) {
  const { appRoot, documents, converted } = args;
  const removed = args.deletions.map(({ sourceId }) => String(sourceId));
  const kept = args.lando4Layers.filter(({ layerId }) => !converted.has(layerId));
  if (!kept.some(hasIncludes)) return;
  const decoder = new TextDecoder();
  const layers = landofileLayerPaths(appRoot).flatMap(({ yamlPath, typescriptPath: _, ...position }) => {
    const file = basename(yamlPath);
    const document =
      kept.some(({ layerId }) => layerId === position.layer) && !removed.includes(file)
        ? documents.find(({ path }) => path === file)
        : undefined;
    const content = converted.get(position.layer) ?? (document && decoder.decode(document.bytes));
    return content === undefined ? [] : [{ layer: { ...position, filePath: yamlPath }, content }];
  });
  yield* checkLocalIncludes(appRoot, layers, removed).pipe(
    mapFailures(
      (cause) =>
        new ConfigTranslateError({
          message: `The app would not load with the converted files. ${
            (cause instanceof LandofileValidationError || cause instanceof LandofileIncludeError) &&
            cause.file !== undefined
              ? `${relative(appRoot, cause.file)}, `
              : ""
          }${describeFailure(cause)}`,
          cause,
          remediation: `${"remediation" in cause ? cause.remediation : "Fix the include."} Then translate again. Nothing was written.`,
        }),
    ),
  );
});
