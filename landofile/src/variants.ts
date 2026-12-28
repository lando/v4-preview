import { mapFailures } from "@lando/sdk/command-result";
import {
  VARIANT_EXCLUDED_FIELDS,
  type ValueWithOrigins,
  isLandofileOverride,
  isLandofileReset,
  isPlainRecord,
  valueOriginAt,
} from "@lando/sdk/landofile";
import { BuildBlock } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { type IncludeMaterializationContext, materializeConditions } from "./include-conditions.ts";
import { resolveLandofileLoadExpressions } from "./load-expression.ts";
import { createLoadFailureRecorder, finishLoadStage, loadPathBlocked } from "./load-failures.ts";
import { normalizeEnvironmentSites } from "./normalize-environment-sites.ts";
import { prepareOverlay } from "./pipeline/prepare.ts";
import { type AuthoredDocument, type AuthoredOrigin, normalizeReferencedFiles } from "./provenance.ts";
import { detectTemplateDirective } from "./template-render.ts";
import { landofileValidationError, validationErrorFromCause } from "./validation.ts";
import { forbiddenVariantKey, valueAtPath } from "./validation-suggestions.ts";

/** Both authored and normalized builds count, but build scripts alone supply no image. */
export const definesService = (raw: unknown): boolean => {
  const service = isLandofileOverride(raw) ? raw.value : raw;
  if (!isPlainRecord(service)) return false;
  if (service.type !== undefined || service.image !== undefined || service.from !== undefined) return true;
  const build = isLandofileOverride(service.build) ? service.build.value : service.build;
  if (build === undefined) return false;
  if (isPlainRecord(build) && build.context !== undefined) return true;
  const decoded = Schema.decodeUnknownResult(BuildBlock)(build);
  return Result.isSuccess(decoded) && decoded.success.context !== undefined;
};

// Decode only the envelope here. Payloads are overlays, not complete service definitions.
const VariantList = Schema.Struct({
  variants: Schema.Array(
    Schema.Struct({
      when: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.String])),
      config: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
});

export const selectVariants = Effect.fnUntraced(function* (
  source: AuthoredDocument,
  context: IncludeMaterializationContext,
) {
  const overlays: ValueWithOrigins<AuthoredOrigin>[] = [];
  if (!Object.hasOwn(source.value, "variants")) return { document: source, overlays };
  const { variants, ...value } = source.value;
  const { origins, documents } = source.provenance;
  const children = new Map(origins.children);
  children.delete("variants");
  const provenance = { ...source.provenance, origins: { ...origins, children } };
  // Lock update and verification traverse only include edges.
  if (context.scope.includeMode === "all") return { document: { value, provenance }, overlays };
  const file = context.source.sourcePath;
  const decoded = yield* Schema.decodeUnknownEffect(VariantList)(
    { variants },
    {
      onExcessProperty: "error",
      errors: "all",
    },
  ).pipe(
    mapFailures((cause) =>
      validationErrorFromCause(file, source.value, cause, { provenance: source.provenance }),
    ),
  );
  const forbidden = decoded.variants.flatMap(({ config }, index) =>
    VARIANT_EXCLUDED_FIELDS.filter((key) => Object.hasOwn(config, key)).map((key) => {
      const path = ["variants", index, "config", key];
      return {
        path,
        source: valueOriginAt(origins, path).source,
        ...forbiddenVariantKey(key),
      };
    }),
  );
  if (forbidden.length > 0) return yield* landofileValidationError(file, forbidden, { documents });
  const recorder = context.scope.recorder ?? createLoadFailureRecorder();
  const scope = { ...context.scope, recorder, pendingSites: context.scope.pendingSites ?? [] };
  const targets = decoded.variants.map((value, part) => ({ key: "variants" as const, part, value }));
  const conditions = yield* materializeConditions(
    { value: { variants }, provenance: source.provenance },
    targets,
    scope,
  );
  const dependencies = [...provenance.referencedFiles];
  const skippedServices: { source: AuthoredOrigin; when: string | false }[] = [];
  const skippedTooling = new Set<string>();
  const skippedVariantKeys = new Set<string>();
  const authored = documents.find((document) => document.file === file);
  const wholeFileLando =
    authored?.form === "yaml" &&
    authored.include === undefined &&
    detectTemplateDirective(authored.content)?.engineId === "lando";
  for (const { value: entry, part } of targets) {
    const path = ["variants", part, "config"];
    const origin = valueOriginAt(origins, path);
    if (loadPathBlocked(recorder, valueOriginAt(origins, ["variants", part]).source)) continue;
    if (
      entry.when !== undefined &&
      entry.when !== true &&
      valueAtPath(conditions.value, ["variants", part, "when"]) !== true
    ) {
      for (const key of Object.keys(entry.config)) skippedVariantKeys.add(key);
      const services = isLandofileOverride(entry.config.services)
        ? entry.config.services.value
        : entry.config.services;
      if (isPlainRecord(services)) {
        for (const [name, raw] of Object.entries(services)) {
          if (definesService(raw))
            skippedServices.push({
              source: valueOriginAt(origin, ["services", name]).source,
              when: entry.when,
            });
        }
      }
      const tooling = isLandofileOverride(entry.config.tooling)
        ? entry.config.tooling.value
        : entry.config.tooling;
      if (isPlainRecord(tooling) && !isLandofileReset(tooling)) {
        for (const [name, raw] of Object.entries(tooling)) {
          const task = isLandofileOverride(raw) ? raw.value : raw;
          const disabled = task === false || (isPlainRecord(task) && task.disabled === true);
          if (!disabled && !isLandofileReset(task)) skippedTooling.add(name);
        }
      }
      continue;
    }
    const resolved = yield* resolveLandofileLoadExpressions({
      value: entry.config,
      document: source.value,
      pathPrefix: path,
      wholeFileLando,
      source: context.source,
      policy: context.policy,
      recorder,
      environmentRecorder: scope.environmentRecorder,
      pendingSites: scope.pendingSites,
    });
    dependencies.push(...resolved.dependencies);
    if (context.onRelaxedRead !== undefined)
      for (const read of resolved.relaxedReads)
        yield* context.onRelaxedRead({ ...read, sourcePath: file, appRoot: context.source.appRoot });
    const prepared = yield* prepareOverlay(resolved.value, origin.source, entry.config, wholeFileLando);
    overlays.push(normalizeEnvironmentSites({ ...prepared, recorder, documents }));
  }
  if (context.scope.recorder === undefined) yield* finishLoadStage(file, recorder);
  return {
    document: {
      value,
      provenance: {
        ...provenance,
        skippedServices,
        ...(skippedTooling.size === 0 ? {} : { skippedTooling: [...skippedTooling] }),
        ...(skippedVariantKeys.size === 0 ? {} : { skippedVariantKeys: [...skippedVariantKeys] }),
        referencedFiles: normalizeReferencedFiles(dependencies),
      },
    },
    overlays,
  };
});
