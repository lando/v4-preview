import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError } from "@lando/sdk/errors";
import {
  decodeLandofileAuthoringLayer,
  isPlainRecord,
  mergeLandofiles,
  override,
  reset,
} from "@lando/sdk/landofile";
import { mergeRecipeLayers } from "@lando/sdk/recipes";
import type { LandofileLayer } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { equal } from "./layer-delta-values.ts";
import type { V4Wire } from "./lowering-contract.ts";

type Path = ReadonlyArray<string | number>;
interface EmittedLayer {
  readonly layer: LandofileLayer;
  readonly fragment: V4Wire;
}

const differencePath = (left: unknown, right: unknown, path: Path = []): Path | undefined => {
  if (equal(left, right, path)) return undefined;
  if (!isPlainRecord(left) || !isPlainRecord(right)) return path;
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (Object.hasOwn(left, key) !== Object.hasOwn(right, key)) return [...path, key];
    const child = differencePath(left[key], right[key], [...path, key]);
    if (child !== undefined) return child;
  }
  return undefined;
};

const valueAt = (value: unknown, path: Path): unknown => {
  let current = value;
  for (const segment of path) current = isPlainRecord(current) ? current[String(segment)] : undefined;
  return current;
};

const replaceAt = (value: unknown, path: Path, replacement: unknown): Record<string, unknown> => {
  const [head, ...tail] = path;
  const parent = isPlainRecord(value) ? value : {};
  if (typeof head !== "string") return parent;
  return { ...parent, [head]: tail.length === 0 ? replacement : replaceAt(parent[head], tail, replacement) };
};

/** A file to write, the document it has to resolve to with the files below it, and where a repair reads. */
export interface PlannedLayer extends EmittedLayer {
  readonly desired: V4Wire;
  /** Complete values for the file's own settings, when `desired` also holds settings its variants add. */
  readonly source?: V4Wire;
}

/** Fold layers over a file that holds the recipe as written, or resolve live ones the way loading will. */
export type LayerResolution = "fold" | "select-variants";

const resolved = (layers: readonly V4Wire[], resolution: LayerResolution) =>
  resolution === "fold" ? Result.succeed(mergeLandofiles(layers)) : mergeRecipeLayers(layers);

export const replayDecodedDeltas = Effect.fnUntraced(function* (
  planned: ReadonlyArray<PlannedLayer>,
  resolution: LayerResolution,
  /** The Lando 4 files below all of these. Folded documents include them, and live ones leave them out. */
  under: readonly EmittedLayer[] = [],
): Effect.fn.Return<ReadonlyArray<EmittedLayer>, ConfigTranslateError> {
  const resolve = (layers: readonly V4Wire[]) =>
    Effect.fromResult(resolved(layers, resolution)).pipe(
      mapFailures(
        (message) =>
          new ConfigTranslateError({
            translator: "lando3",
            message,
            remediation: "Correct the bundled recipe's variants.",
          }),
      ),
    );
  const written: V4Wire[] = under.map(({ fragment }) => fragment);
  const result: EmittedLayer[] = [];
  for (const { layer, desired, source = desired, fragment } of planned) {
    let candidate = fragment;
    const lower = yield* resolve(written);
    // Files below can hold variants that follow the options of a recipe only named here.
    const { recipe } = desired;
    const base = yield* resolve([
      ...under.map((file) => file.fragment),
      ...(recipe === undefined ? [] : [{ recipe }]),
    ]);
    const over = (settings: V4Wire) =>
      under.length === 0 || resolution === "fold" ? settings : mergeLandofiles([base, settings]);
    const expected = mergeLandofiles([
      yield* decodeLandofileAuthoringLayer(layer, over(desired)).pipe(
        mapFailures(
          (cause) =>
            new ConfigTranslateError({
              message: `Invalid desired ${layer} prefix.`,
              cause,
              remediation: "Provide complete independently valid layer values before translating.",
            }),
        ),
      ),
    ]);
    const replaced = new Set<string>();
    while (true) {
      const decoded = yield* Effect.result(decodeLandofileAuthoringLayer(layer, candidate, lower));
      const merged = Result.isSuccess(decoded) ? yield* resolve([...written, decoded.success]) : undefined;
      if (Result.isSuccess(decoded) && equal(merged, expected)) {
        written.push(decoded.success);
        result.push({ layer, fragment: candidate });
        break;
      }
      let path = Result.isFailure(decoded)
        ? decoded.failure._tag === "LandofileValidationError"
          ? (decoded.failure.issues[0]?.path.slice(0, -1) ?? [])
          : []
        : (differencePath(merged, expected) ?? []);
      const arrayIndex = path.findIndex((segment) => typeof segment === "number");
      if (arrayIndex >= 0) path = path.slice(0, arrayIndex);
      while (path.length > 0 && replaced.has(JSON.stringify(path))) path = path.slice(0, -1);
      if (path.length === 0 || path[0] === "variants")
        return yield* Effect.fail(
          new ConfigTranslateError({
            message: `Cannot express the decoded ${layer} prefix as a native Landofile layer.`,
            remediation: "Replace the containing configuration with a complete valid Landofile value.",
          }),
        );
      replaced.add(JSON.stringify(path));
      const replacement = valueAt(over(source), path);
      candidate = replaceAt(candidate, path, replacement === undefined ? reset() : override(replacement));
    }
  }
  return result;
});
