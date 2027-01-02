import { containsExpressionOpener } from "@lando/sdk/expressions";
import {
  decodeLandofileSourceValue,
  isMergeDirective,
  isPlainRecord,
  landofileLayerRank,
} from "@lando/sdk/landofile";
import {
  type ConfigTranslateDiagnostic,
  type ConfigTranslateDocumentSetInput,
  ConfigTranslateOutput,
  type ConfigTranslateResult,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { LANDO3_LAYER_BASENAMES, lando3TargetLayer } from "./contract.ts";
import type { AppFile } from "./file-dialects.ts";
import type { V4Wire } from "./lowering-contract.ts";
import {
  type PhpExtensionReviewInput,
  phpExtensionCandidates,
  phpExtensionReviews,
} from "./php-extension-review.ts";
import { mapping, recipeOptionsForLayers, recipeValue } from "./recipe-layer-choices.ts";
import { spanOf } from "./service-diagnostics.ts";

const plainMapping = (value: unknown): value is V4Wire => isPlainRecord(value) && !isMergeDirective(value);

const entryFor = (fragment: V4Wire, service: string): unknown =>
  plainMapping(fragment.services) && Object.hasOwn(fragment.services, service)
    ? fragment.services[service]
    : undefined;

const ownershipFields = ["api", "type", "from", "image", "build", "extensions"] as const;
const affectsOwner = (fragment: V4Wire, service: string): boolean => {
  if (fragment.services !== undefined && !plainMapping(fragment.services)) return true;
  const entry = entryFor(fragment, service);
  return (
    entry !== undefined &&
    (!plainMapping(entry) || ownershipFields.some((field) => Object.hasOwn(entry, field)))
  );
};

const literalList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) &&
  value.every((entry: unknown) => typeof entry === "string" && !containsExpressionOpener(entry));

const variantAffectsOwner = (
  variants: unknown,
  service: string,
  names: readonly string[],
  options: V4Wire,
): boolean =>
  variants !== undefined &&
  (!Array.isArray(variants) ||
    variants.some((variant: unknown) => {
      const { config, when } = mapping(variant);
      // A runtime or recipe option change can select this branch after conversion.
      if (!plainMapping(config) || config.includes !== undefined || config.recipe !== undefined) return true;
      if (!affectsOwner(config, service)) return false;
      if (when !== undefined && typeof recipeValue(when, options) !== "boolean") return true;
      const entry = entryFor(config, service);
      if (!plainMapping(entry)) return true;
      const { extensions, ...settings } = entry;
      return (
        ownershipFields.some((field) => Object.hasOwn(settings, field)) ||
        !literalList(extensions) ||
        extensions.length === 0 ||
        extensions.some((name) => names.includes(name))
      );
    }));

type CommitSet = Pick<ConfigTranslateResult, "outputs" | "deletions">;
const decodeOutput = Schema.decodeUnknownResult(ConfigTranslateOutput);

export const restorePhpExtensions = ({
  commit,
  input,
  files,
  reviewInput,
  blocked,
}: {
  readonly commit: CommitSet;
  readonly input: ConfigTranslateDocumentSetInput;
  readonly files: readonly AppFile[];
  readonly reviewInput: PhpExtensionReviewInput;
  readonly blocked: boolean;
}): {
  readonly outputs: CommitSet["outputs"];
  readonly diagnostics: readonly ConfigTranslateDiagnostic[];
} => {
  const reviews = phpExtensionReviews(reviewInput);
  if (input.restorePhpExtensions !== true) return { outputs: commit.outputs, diagnostics: reviews };

  const outputs = [...commit.outputs];
  const native = outputs.map(({ fragment }) => mapping(decodeLandofileSourceValue(fragment)));
  const replaced = new Set(outputs.map(({ targetLayer }) => targetLayer));
  const writtenIds = new Set([
    ...outputs.flatMap(({ sourceIds }) => sourceIds),
    ...commit.deletions.map(({ sourceId }) => sourceId),
  ]);
  const kept = input.currentLowerV4Fragments
    .filter(({ layerId }) => !replaced.has(layerId))
    .map(({ layerId, fragment }) => ({ layerId, fragment: mapping(decodeLandofileSourceValue(fragment)) }));
  const filesById = new Map(files.map((file) => [file.document.sourceId, file]));
  const unread = input.documents.find(({ path, sourceId }) => {
    if (writtenIds.has(sourceId)) return false;
    const file = filesById.get(sourceId);
    const name = path ?? String(sourceId);
    const known = LANDO3_LAYER_BASENAMES.find(
      ([, stem]) => name === `${stem}.yml` || name === `${stem}.yaml` || name === `${stem}.ts`,
    );
    if (known === undefined) return false;
    return file?.dialect === "lando3" || !kept.some(({ layerId }) => layerId === lando3TargetLayer(known[0]));
  });

  const layers = [...native, ...kept.map(({ fragment }) => fragment)];
  const options = recipeOptionsForLayers(reviewInput.layers);
  const reviewsByService = new Map(reviews.map((review) => [review.compatibility?.service, review]));
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  for (const [service, occurrence] of phpExtensionCandidates(reviewInput)) {
    const compatibility = reviewsByService.get(service)?.compatibility;
    const location = { sourceId: occurrence.sourceId, keyPath: occurrence.keyPath, ...spanOf(occurrence) };
    const skip = (reason: string) =>
      diagnostics.push({
        ...location,
        kind: "needs-review",
        message: `${service}: skipped PHP extension restoration because ${reason}.`,
        remediation:
          "Check the effective PHP service and add the supported extensions you need to its owning layer.",
      });
    if (blocked) {
      skip("the conversion contains unsupported settings");
      continue;
    }
    if (unread !== undefined) {
      skip(`${unread.path ?? unread.sourceId} is an unconverted or unverified Landofile`);
      continue;
    }

    const owners = outputs.flatMap((output, index) => {
      const entry = entryFor(native[index] ?? {}, service);
      return plainMapping(entry) && Object.hasOwn(entry, "type") ? [{ output, entry, index }] : [];
    });
    const [owner] = owners;
    if (
      owners.length !== 1 ||
      owner === undefined ||
      !input.writableLayerIds.includes(owner.output.targetLayer)
    ) {
      skip("no single writable output defines its PHP type");
      continue;
    }
    const { output, entry, index } = owner;
    const targetLayer = output.targetLayer;
    if (kept.some(({ layerId }) => landofileLayerRank(layerId) > landofileLayerRank(targetLayer))) {
      skip("a retained Landofile loads above the owning output");
      continue;
    }
    if (layers.some(({ includes }) => includes !== undefined)) {
      skip("an include can affect the effective service");
      continue;
    }
    if (
      layers.some(({ variants }) =>
        variantAffectsOwner(variants, service, compatibility?.missing ?? [], options),
      )
    ) {
      skip("a variant can affect PHP ownership or extension selection");
      continue;
    }
    if (layers.some((layer, layerIndex) => layerIndex !== index && affectsOwner(layer, service))) {
      skip("another layer sets PHP ownership or extensions");
      continue;
    }
    // The review proves the stock build and version in the converted prefix.
    // The checks above also account for layers that the review cannot see.
    if (
      compatibility === undefined ||
      entry.from !== undefined ||
      entry.image !== undefined ||
      isMergeDirective(entry.build) ||
      recipeValue(entry.type, options) !== `php:${compatibility.phpVersion}`
    ) {
      skip("stock PHP ownership and its supported extensions could not be confirmed");
      continue;
    }
    if (
      compatibility.uncertain.length > 0 ||
      (entry.extensions !== undefined && !literalList(entry.extensions))
    ) {
      skip("the existing extension selection is conditional or uses a merge directive");
      continue;
    }

    const wire = output.fragment;
    if (!plainMapping(wire)) {
      skip("the owning output is not a plain authoring mapping");
      continue;
    }
    const services = mapping(wire.services);
    const wireEntry = mapping(services[service]);
    const previous = literalList(wireEntry.extensions) ? wireEntry.extensions : [];
    const names = compatibility.missing.filter((name) => !previous.includes(name));
    if (names.length === 0) continue;
    const updated = decodeOutput(
      {
        ...output,
        fragment: {
          ...wire,
          services: { ...services, [service]: { ...wireEntry, extensions: [...previous, ...names] } },
        },
      },
      { onExcessProperty: "error" },
    );
    if (Result.isFailure(updated)) {
      skip("the restored extensions do not validate in the owning output");
      continue;
    }
    outputs[index] = updated.success;
    diagnostics.push({
      ...location,
      kind: "generated",
      message: `Restored PHP extensions for ${service} in the ${targetLayer} layer: ${names.join(", ")}.`,
      restoredPhpExtensions: { service, targetLayer, names },
    });
  }

  if (diagnostics.every(({ kind }) => kind !== "generated"))
    return { outputs, diagnostics: [...reviews, ...diagnostics] };
  const updated = outputs.map(({ fragment }) => mapping(decodeLandofileSourceValue(fragment)));
  const refreshed = phpExtensionReviews({
    ...reviewInput,
    layers: [...reviewInput.layers.slice(0, -commit.outputs.length), ...updated],
  });
  return { outputs, diagnostics: [...refreshed, ...diagnostics] };
};
