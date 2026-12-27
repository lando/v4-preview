import { basename, posix, relative } from "node:path";
import { landofileLayerPaths } from "@lando/landofile/layers";
import { checkLocalIncludes } from "@lando/landofile/root-compile";
import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError, LandofileValidationError } from "@lando/sdk/errors";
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

const includesOf = ({ fragment }: ConfigTranslateLayerFragment): readonly unknown[] =>
  Object.entries(fragment).flatMap(([key, authored]) => {
    if (!["include", "includes", "toolingIncludes"].includes(key)) return [];
    const value: unknown = isOverrideWire(authored) ? authored.value : authored;
    return Predicate.isObjectOrArray(value) ? Object.values(value) : [];
  });

const sourceOf = (include: unknown): unknown =>
  Predicate.hasProperty(include, "source") ? include.source : include;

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
  const kept = args.lando4Layers.filter(({ layerId }) => !converted.has(layerId));
  const sources = kept.flatMap(includesOf).map(sourceOf);
  if (sources.length === 0) return;
  for (const { sourceId } of args.deletions)
    if (sources.some((source) => typeof source === "string" && posix.normalize(source) === sourceId))
      return yield* new ConfigTranslateError({
        message: `A Lando 4 file includes ${sourceId}, which this conversion removes.`,
        remediation: "Remove the include, then translate again. Nothing was written.",
      });
  const decoder = new TextDecoder();
  const layers = landofileLayerPaths(appRoot).flatMap(({ yamlPath, typescriptPath: _, ...position }) => {
    const document = kept.some(({ layerId }) => layerId === position.layer)
      ? documents.find(({ path }) => path === basename(yamlPath))
      : undefined;
    const content = converted.get(position.layer) ?? (document && decoder.decode(document.bytes));
    return content === undefined ? [] : [{ layer: { ...position, filePath: yamlPath }, content }];
  });
  yield* checkLocalIncludes(appRoot, layers).pipe(
    mapFailures(
      (cause) =>
        new ConfigTranslateError({
          message: `The app would not load with the converted files. ${
            cause instanceof LandofileValidationError ? `${relative(appRoot, cause.file)}, ` : ""
          }${describeFailure(cause)}`,
          cause,
          remediation: `${"remediation" in cause ? cause.remediation : "Fix the include."} Then translate again. Nothing was written.`,
        }),
    ),
  );
});
