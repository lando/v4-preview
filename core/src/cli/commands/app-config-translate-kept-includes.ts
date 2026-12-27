import { realpath } from "node:fs/promises";
import { basename, join, relative } from "node:path";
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
  Object.entries(fragment).some(([key, authored]) => {
    if (!["include", "includes", "toolingIncludes"].includes(key)) return false;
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
  const kept = args.lando4Layers.filter(({ layerId }) => !converted.has(layerId));
  if (!kept.some(hasIncludes)) return;
  const decoder = new TextDecoder();
  const layers = landofileLayerPaths(appRoot).flatMap(({ yamlPath, typescriptPath: _, ...position }) => {
    const document = kept.some(({ layerId }) => layerId === position.layer)
      ? documents.find(({ path }) => path === basename(yamlPath))
      : undefined;
    const content = converted.get(position.layer) ?? (document && decoder.decode(document.bytes));
    return content === undefined ? [] : [{ layer: { ...position, filePath: yamlPath }, content }];
  });
  const removed = yield* Effect.promise(() =>
    Promise.all(args.deletions.map(({ sourceId }) => realpath(join(appRoot, sourceId)))),
  );
  const includesRemoved = (file: string) =>
    new ConfigTranslateError({
      message: `A Lando 4 file includes ${relative(appRoot, file)}, which this conversion removes.`,
      remediation: "Remove the include, then translate again. Nothing was written.",
    });
  const included = yield* checkLocalIncludes(appRoot, layers).pipe(
    mapFailures((cause) => {
      const isInvalid = cause instanceof LandofileValidationError;
      const file = isInvalid ? cause.file : cause instanceof LandofileIncludeError ? cause.source : undefined;
      // Its Lando 3 settings are no use to fix.
      if (file !== undefined && removed.includes(file)) return includesRemoved(file);
      return new ConfigTranslateError({
        message: `The app would not load with the converted files. ${
          isInvalid ? `${relative(appRoot, cause.file)}, ` : ""
        }${describeFailure(cause)}`,
        cause,
        remediation: `${"remediation" in cause ? cause.remediation : "Fix the include."} Then translate again. Nothing was written.`,
      });
    }),
  );
  const file = removed.find((path) => included.includes(path));
  if (file !== undefined) return yield* includesRemoved(file);
});
