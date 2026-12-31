import { basename } from "node:path";
import { folderAppName } from "@lando/landofile/app-name";
import { authoredSourceDocument } from "@lando/landofile/authored-literal";
import { landofileLayerPaths } from "@lando/landofile/layers";
import { provenanceOf } from "@lando/landofile/provenance";
import {
  acquireLandofileRootLayers,
  composeLandofileRootLayers,
  finishLoadStage,
} from "@lando/landofile/service";
import { mapFailures, structuralRedaction } from "@lando/sdk/command-result";
import { ConfigError, LandofileWriteValidationError } from "@lando/sdk/errors";
import { encodeLandofileSourceValue } from "@lando/sdk/landofile";
import {
  LandofileShape,
  LandofileSourceValue,
  parseConfigSelector,
  validationIssue,
} from "@lando/sdk/schema";
import { LandofileService } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { authoredMasking, readConfigValue } from "../config-write/selector.ts";
import { loadUserLandofile } from "../landofile/app-resolution.ts";
import {
  type LandofileRedactionValues,
  collectAuthoredRedactionTokens,
  mergeLandofileRedactionValues,
  registerLandofileRedaction,
  registerResolvedLandofileRedaction,
  withEventCommandRedaction,
} from "../services/app-plan-redaction.ts";
import { findDiscoveredLandofilePath, scopedLandofileRuntimeInputs } from "../services/landofile-live.ts";

export const APP_CONFIG_SUBCOMMANDS = [
  "view",
  "get",
  "set",
  "unset",
  "edit",
  "validate",
  "describe",
] as const;

export interface AppConfigViewOptions {
  readonly source?: "raw" | "merged" | "resolved";
  readonly path?: string;
  readonly key?: string;
  readonly subcommand?: (typeof APP_CONFIG_SUBCOMMANDS)[number];
  readonly cwd?: string;
}

const inspectionValue = (value: unknown) =>
  Schema.decodeUnknownEffect(LandofileSourceValue)(value).pipe(
    mapFailures(
      (cause) =>
        new ConfigError({
          message: "Landofile inspection requires serializable source data.",
          cause,
          remediation:
            "Remove non-serializable values from the Landofile sources, then retry `lando app:config`.",
        }),
    ),
  );

const sourceValue = (value: unknown) =>
  Effect.try({
    try: () => encodeLandofileSourceValue(value),
    catch: (cause) =>
      new ConfigError({
        message: "Landofile inspection requires serializable source data.",
        cause,
        remediation:
          "Remove non-serializable values from the Landofile sources, then retry `lando app:config`.",
      }),
  }).pipe(Effect.flatMap(inspectionValue));

/** Register tiers; only substring values travel on the command result. */
const attachRedaction = Effect.fnUntraced(function* (
  parts: readonly LandofileRedactionValues[],
  documents: Iterable<unknown>,
  appRoot: string,
) {
  const values = yield* registerLandofileRedaction(
    yield* withEventCommandRedaction(mergeLandofileRedactionValues(...parts), documents, { appRoot }),
  );
  return values.substring;
});

export const appConfigView = Effect.fn("AppOperation.configView")(function* (options: AppConfigViewOptions) {
  const selector = options.subcommand === "get" ? (options.key ?? options.path) : options.path;
  const first = selector ? parseConfigSelector(selector)?.[0] : undefined;
  const variant = first?._tag === "Key" && first.key === "variants";
  const source = options.source ?? (options.subcommand === "get" && variant ? "raw" : "resolved");
  if (options.subcommand === "get" && selector === undefined)
    return yield* Effect.fail(
      new LandofileWriteValidationError({
        message: "`app config get` requires a <key.path>.",
        file: "",
        issues: [validationIssue([], "Missing key path.")],
        remediation: "Usage: `lando app config get <key.path>`.",
      }),
    );
  const projection =
    selector === undefined
      ? {}
      : options.subcommand === "get"
        ? { subcommand: "get" as const, key: selector }
        : { path: selector };
  switch (source) {
    case "raw":
    case "merged": {
      const { appRoot } = yield* findDiscoveredLandofilePath(options.cwd);
      const inputs = yield* scopedLandofileRuntimeInputs;
      if (source === "raw") {
        const acquired = yield* acquireLandofileRootLayers(appRoot, inputs);
        const layers = yield* Effect.forEach(acquired.sources, ({ source, layer }) =>
          Effect.gen(function* () {
            // Variant paths address authored fields, not the transport envelope around !override.
            const tree = variant ? source.value : yield* sourceValue(source.value);
            const selected =
              selector === undefined
                ? tree
                : yield* readConfigValue(tree, selector, source.file, {
                    ...authoredMasking,
                    native: variant,
                  });
            const document =
              selected === undefined
                ? undefined
                : yield* Schema.decodeUnknownEffect(LandofileSourceValue)(
                    variant ? yield* sourceValue(selected) : selected,
                  ).pipe(Effect.orDie);
            return {
              layer: layer.layer,
              file: source.file,
              form: source.form,
              ...(document === undefined ? {} : { document }),
            };
          }),
        );
        const sourceValues = yield* Effect.forEach(acquired.sources, ({ source }) =>
          authoredSourceDocument({
            file: source.file,
            form: source.form,
            layer: source.context.layer,
            document: source.value,
            content: source.content,
            digest: source.digest,
          }).pipe(
            Effect.map((authored) => collectAuthoredRedactionTokens(authored.value, authored.provenance)),
            Effect.catchTag("LandofileValidationError", () =>
              Effect.succeed(collectAuthoredRedactionTokens(source.value, undefined)),
            ),
          ),
        );
        const redactionTokens = yield* attachRedaction(
          sourceValues,
          acquired.sources.map(({ source }) => source.value),
          appRoot,
        );
        if (options.subcommand === "get")
          return {
            source,
            ...projection,
            redactionTokens,
            ...(layers.some((layer) => layer.document !== undefined) ? { value: layers } : {}),
          };
        return { source, ...projection, layers, redactionTokens };
      }
      const composed = yield* composeLandofileRootLayers(appRoot, inputs);
      const canonicalFile =
        composed.sources.find(({ layer }) => layer.layer === "canonical")?.source.file ?? appRoot;
      if (composed.runtime.recorder !== undefined)
        yield* finishLoadStage(canonicalFile, composed.runtime.recorder);
      const sourceValues = yield* Effect.forEach(composed.documents, (document) =>
        authoredSourceDocument(document).pipe(
          Effect.map((authored) => collectAuthoredRedactionTokens(authored.value, authored.provenance)),
        ),
      );
      const redactionTokens = yield* attachRedaction(
        sourceValues,
        [composed.merged.value, ...composed.documents.map(({ document }) => document)],
        appRoot,
      );
      const landofile = yield* sourceValue(composed.merged.value);
      if (selector === undefined)
        return {
          source,
          app:
            typeof composed.merged.value.name === "string"
              ? composed.merged.value.name
              : yield* folderAppName(appRoot),
          landofile,
          redactionTokens,
          layerFiles: composed.sources.map(({ source }) => basename(source.file)),
        };
      const selected = yield* readConfigValue(landofile, selector, canonicalFile, {
        ...authoredMasking,
        native: false,
      });
      return {
        source,
        ...projection,
        redactionTokens,
        ...(selected === undefined ? {} : { value: selected }),
      };
    }
    case "resolved": {
      const service = yield* LandofileService;
      const loadedLandofile = yield* loadUserLandofile(service);
      const landofile = loadedLandofile.document;
      const provenance = provenanceOf(loadedLandofile);
      const { substring: redactionTokens } = yield* registerResolvedLandofileRedaction(loadedLandofile);
      const metadata = {
        app: landofile.name,
        sources: provenance?.includeSources ?? [],
        redactionTokens,
      };
      if (selector === undefined) {
        // Provenance also contains includes and tooling fragments. Match only
        // loaded root files, in precedence order, without rediscovering them.
        const files = new Set(provenance?.documents.filter((doc) => !doc.include).map((doc) => doc.file));
        const layerFiles = landofileLayerPaths(loadedLandofile.context.appRoot)
          .flatMap(({ yamlPath, typescriptPath }) => [yamlPath, typescriptPath])
          .filter((file) => files.has(file))
          .map((file) => basename(file));
        return {
          source,
          layerFiles,
          ...metadata,
          landofile,
          pendingPaths: loadedLandofile.pendingSites.map(({ path }) => path),
        };
      }
      const encoded = yield* Schema.encodeEffect(LandofileShape)(landofile, {
        onExcessProperty: "error",
      }).pipe(
        mapFailures(
          (cause) =>
            new ConfigError({
              message: "Cannot encode the resolved Landofile for inspection.",
              cause,
              remediation: "Run `lando app:config:lint` to check the Landofile and its sources.",
            }),
        ),
      );
      const selected = yield* readConfigValue(encoded, selector, provenance?.landofilePath ?? "", {
        policy: structuralRedaction(LandofileShape),
      });
      return {
        source,
        ...metadata,
        ...projection,
        ...(selected === undefined ? {} : { value: yield* inspectionValue(selected) }),
      };
    }
  }
});
