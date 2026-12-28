/**
 * Which version of Lando each of an app's files is written for. Detection and conversion both start here,
 * so they always agree.
 *
 * A file is Lando 4 only when it is valid Lando 4 and has something Lando 3 could not have meant.
 */
import {
  authoredRecipeId,
  isMarkedLando4,
  isOlderLando4ServiceApi,
  isPlainRecord,
  readLandofileFragment,
} from "@lando/sdk/landofile";
import {
  type ConfigTranslateDocument,
  type LandofileLayer,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { Effect, Option, Result } from "effect";
import { VERSION_REQUIRED } from "./catalog.ts";
import {
  type Lando3Path,
  type Lando3SourceLayer,
  lando3SourceLayerOrder,
  lando3TargetLayer,
} from "./contract.ts";
import { mergedToPlain } from "./legacy-merge.ts";
import type { V4Wire } from "./lowering-contract.ts";
import { decodeLando3Landofile } from "./model.ts";
import { mapping } from "./recipe-layer-choices.ts";
import { type Lando3Signal, lando3Signals } from "./signals.ts";
import { isAppRootLando3Layer, sourceLayerForDocument } from "./source-layers.ts";
import { hasTopLevelDisposition } from "./top-level-dispositions.ts";
import { readSource } from "./translator-source.ts";

export interface AppFile {
  readonly document: ConfigTranslateDocument;
  readonly name: string;
  readonly layer: Lando3SourceLayer;
  readonly target: LandofileLayer;
  /** `both` is valid Lando 4 that Lando 3 reads too. `broken-lando4` says it is Lando 4 but is not valid. */
  readonly dialect: "lando3" | "lando4" | "both" | "broken-lando4";
  /** Why the file is not valid Lando 4, without quoting it. */
  readonly problem: string | undefined;
  readonly signals: readonly Lando3Signal[];
  readonly hasSettings: boolean;
  /** The recipe the file names, and how: Lando 3 used a plain string, Lando 4 a mapping with an id. */
  readonly recipe: { readonly name: string; readonly isLando4: boolean } | undefined;
}

const DIRECTIVES: ReadonlySet<string> = new Set(["!reset", "!override"]);

const isRaw = ({ type }: V4Wire): boolean => type === "lando" || type === "compose";

/** Lando 3 took a raw service's image from its nested `services` and ignored one written beside it. */
const hasIgnoredImage = (service: V4Wire): boolean =>
  isRaw(service) && (service.api === undefined || service.api === 3) && service.image !== undefined;

/**
 * Lando 4 settings that Lando 3 builders read too, though its docs only had them under `overrides`. Reading a
 * Lando 4 file as Lando 3 could change what it does: a relative volume source meant another directory.
 */
const LANDO4_SETTINGS = ["entrypoint", "image", "ports", "volumes", "working_dir"];

/** The ones a raw service had beside `services`. */
const RAW_SETTINGS: ReadonlySet<string> = new Set(["image", "volumes"]);

/** The members of a Lando 3 `healthcheck`. Its docs spelled `retry` as `retries`. */
const LANDO3_HEALTHCHECK: ReadonlySet<string> = new Set([
  "cmd",
  "command",
  "delay",
  "retries",
  "retry",
  "user",
]);

const hasLando4Setting = (service: V4Wire): boolean =>
  (service.api === undefined || service.api === 3) &&
  // Lando 4 refuses such a service, so nobody runs the file there.
  !VERSION_REQUIRED.has(String(service.type)) &&
  (LANDO4_SETTINGS.some((key) => service[key] !== undefined && !(isRaw(service) && RAW_SETTINGS.has(key))) ||
    Object.keys(mapping(service.healthcheck)).some((key) => !LANDO3_HEALTHCHECK.has(key)));

/** Whether a valid Lando 4 file holds something no one would have written for Lando 3. */
const isOnlyLando4 = (value: V4Wire, lower: ReadonlyMap<string, V4Wire>): boolean => {
  const services = Object.entries(mapping(value.services)).map(([name, service]) => [
    name,
    // Which keys a service accepts depends on its api and type, which a lower file can set.
    isPlainRecord(service) ? { ...lower.get(name), ...service } : service,
  ]);
  const { unknownKeys, tags } = decodeLando3Landofile({
    ...value,
    ...(services.length === 0 ? {} : { services: Object.fromEntries(services) }),
  });
  const isIgnored = (path: Lando3Path) => path.length > 1 || !hasTopLevelDisposition(String(path[0]));
  return (
    isPlainRecord(value.recipe) ||
    services.some(
      ([, service]) => isPlainRecord(service) && (hasLando4Setting(service) || hasIgnoredImage(service)),
    ) ||
    unknownKeys.some(isIgnored) ||
    tags.some(({ tag }) => DIRECTIVES.has(tag))
  );
};

const recipeOf = (value: V4Wire): AppFile["recipe"] => {
  if (typeof value.recipe === "string") return { name: value.recipe, isLando4: false };
  const id = authoredRecipeId(value);
  return id === undefined ? undefined : { name: id, isLando4: true };
};

/**
 * Whether a file is Lando 4 except for keys Lando 4 has since renamed or removed, one of them a version. Lando 3
 * had `runtime: 4` and `api: 4` too, so the rest of the file decides. Only Lando 3 loads `.lando.recipe.yml`,
 * so a load takes a failing `.lando.yml` beside it for Lando 3.
 */
const isOlderLando4 = (
  failure: ReadFailure,
  value: V4Wire,
  lower: ReadonlyMap<string, V4Wire>,
  isBesideRecipeFile: boolean,
): boolean => {
  if (failure._tag !== "LandofileValidationError") return false;
  if (isOlderLando4ServiceApi(value, failure.issues)) return true;
  if (isBesideRecipeFile || !failure.issues.every(({ reason }) => reason === "key.renamed")) return false;
  const hasApi4 = Object.values(mapping(value.services)).some((service) => mapping(service).api === 4);
  return (value.runtime === 4 || hasApi4) && isOnlyLando4(value, lower);
};

type ReadFailure = Effect.Error<ReturnType<typeof readLandofileFragment>>;

const problemOf = (failure: ReadFailure): string => {
  if (failure._tag === "LandofileValidationError") {
    const [issue] = failure.issues;
    if (issue !== undefined) return `${formatValidationIssuePath(issue.path)}: ${issue.message}`;
  }
  return failure._tag === "LandofileParseError" && failure.line !== undefined
    ? `Lando can't read line ${failure.line}.`
    : "Lando can't read it.";
};

/** The Landofiles in an app's root, in the order Lando 3 loaded them. */
export const readAppFiles = Effect.fnUntraced(function* (
  documents: readonly ConfigTranslateDocument[],
): Effect.fn.Return<readonly AppFile[], never> {
  const files: AppFile[] = [];
  const lower = new Map<string, V4Wire>();
  const ordered = documents
    .filter(isAppRootLando3Layer)
    .toSorted(
      (left, right) =>
        lando3SourceLayerOrder(sourceLayerForDocument(left)) -
        lando3SourceLayerOrder(sourceLayerForDocument(right)),
    );
  const hasRecipeFile = ordered.some((document) => sourceLayerForDocument(document) === "recipe");
  for (const document of ordered) {
    const name = document.path ?? String(document.sourceId);
    const layer = sourceLayerForDocument(document);
    const content = new TextDecoder().decode(document.bytes);
    const legacy = yield* Effect.option(readSource(document));
    const value = Option.isSome(legacy) ? mapping(mergedToPlain(legacy.value.source.value)) : {};
    const signals = lando3Signals(document);
    const native = yield* Effect.result(readLandofileFragment({ file: name, content, cwd: "." }));
    const dialect = (): AppFile["dialect"] => {
      // Lando 4 never reads this file, whatever it holds.
      if (layer === "recipe") return "lando3";
      if (Result.isFailure(native))
        return isMarkedLando4(content, value) ||
          (signals.length === 0 &&
            isOlderLando4(native.failure, value, lower, layer === "canonical" && hasRecipeFile))
          ? "broken-lando4"
          : "lando3";
      if (isMarkedLando4(content, value)) return "lando4";
      if (signals.length > 0) return "lando3";
      return isOnlyLando4(value, lower) ? "lando4" : "both";
    };
    files.push({
      document,
      name,
      layer,
      target: lando3TargetLayer(layer),
      dialect: dialect(),
      problem: Result.isFailure(native) ? problemOf(native.failure) : undefined,
      signals,
      hasSettings: Option.isNone(legacy) || Object.keys(value).length > 0,
      recipe: recipeOf(value),
    });
    for (const [service, settings] of Object.entries(mapping(value.services))) {
      const { api, type } = mapping(settings);
      const known = {
        ...(api === undefined ? {} : { api }),
        ...(type === undefined ? {} : { type }),
      };
      lower.set(service, { ...lower.get(service), ...known });
    }
  }
  return files;
});

/** The files a conversion of the whole app replaces. A file valid in both follows the rest of the app. */
export const convertibleFiles = (files: readonly AppFile[]): readonly AppFile[] => {
  const isMixed = files.some(({ dialect }) => dialect === "lando4" || dialect === "broken-lando4");
  const recipe = files.find(({ layer, hasSettings }) => layer === "recipe" && hasSettings);
  return files.filter((file) => {
    switch (file.dialect) {
      case "lando3":
        // Without settings, .lando.recipe.yml has nothing to add to a file that stays as it is.
        return (
          file.layer !== "recipe" ||
          file.hasSettings ||
          !files.some(
            ({ layer, dialect }) =>
              layer === "dist" && (dialect === "lando4" || (dialect === "both" && isMixed)),
          )
        );
      case "both":
        // .lando.recipe.yml becomes part of .lando.dist.yml, so the two convert together.
        return !isMixed || (file.layer === "dist" && recipe !== undefined);
      case "lando4":
      case "broken-lando4":
        return false;
      default:
        return file.dialect satisfies never;
    }
  });
};
