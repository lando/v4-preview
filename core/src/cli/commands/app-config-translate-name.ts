import { relative } from "node:path";
import { findReservedAppName } from "@lando/landofile/app-resolution";
import { isPlainRecord } from "@lando/sdk/landofile";
import {
  type ConfigTranslateDeletion,
  type ConfigTranslateDiagnostic,
  type ConfigTranslateOutput,
  ConfigTranslateSourceId,
  type LandofileLayer,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { layerForSourcePath } from "./app-config-translate-document-set.ts";

/** Blocks a conversion that would leave the app with a name Lando refuses to load. */
export const reservedTranslatedNameDiagnostics = Effect.fnUntraced(function* (
  appRoot: string,
  conversion: {
    readonly outputs: ReadonlyArray<ConfigTranslateOutput>;
    readonly deletions: ReadonlyArray<ConfigTranslateDeletion>;
  },
): Effect.fn.Return<ReadonlyArray<ConfigTranslateDiagnostic>> {
  const { outputs, deletions } = conversion;
  const found = yield* findReservedAppName(
    appRoot,
    new Map<LandofileLayer, Readonly<Record<string, unknown>>>([
      ...deletions.map(({ sourceId }) => [layerForSourcePath(sourceId), {}] as const),
      ...outputs.map(
        ({ fragment, targetLayer }) => [targetLayer, isPlainRecord(fragment) ? fragment : {}] as const,
      ),
    ]),
  );
  if (found === undefined) return [];
  const { suggested } = found.refusal;
  const converted = outputs.find(({ targetLayer }) => targetLayer === found.layer);
  return [
    {
      kind: "unsupported",
      sourceId:
        converted?.sourceIds[0] ??
        ConfigTranslateSourceId.make(relative(appRoot, found.file).replaceAll("\\", "/")),
      keyPath: ["name"],
      message: found.refusal.message,
      remediation: `${found.source === "folder" ? "Add an app name" : "Change the app name"}${suggested === undefined ? "" : `, for example to name: ${suggested}`}, then convert again.`,
    },
  ];
});
