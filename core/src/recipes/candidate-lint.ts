import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { bundledPluginModules } from "@lando/engine/composition";
import { appConfigLint } from "@lando/engine/operations/app-config-lint";
import {
  PluginContributionGraph,
  type PluginContributionGraphShape,
  globalCertificateAuthorities,
  pluginCertificateAuthorities,
} from "@lando/engine/plugins/contribution-graph";
import { systemPluginsFromModules } from "@lando/engine/plugins/plugin-discovery";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import { mountCandidateFiles } from "@lando/landofile/candidate-root";
import { LANDOFILE_NAME } from "@lando/landofile/discovery";
import { sourceCoordinates } from "@lando/landofile/source-coordinates";
import type { ValueOrigins } from "@lando/sdk/landofile";
import { selectedRecipeConfig } from "@lando/sdk/recipes";
import type {
  ConfigLintResult,
  ConfigLintViolation,
  ValidationIssuePath,
  ValidationIssueSource,
} from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { LANDOFILE_YAML_POLICY, readYamlDocument, yamlDocumentValue } from "@lando/sdk/yaml";
import { Context, Effect, Layer, Option } from "effect";
import { recipeSource } from "./compile-diagnostics.ts";
import type { CompiledRecipe } from "./compiled-source.ts";
import type { PreparedRecipeInit } from "./prepared-init-types.ts";
import type { ResolvedRecipeSource } from "./resolved-source-types.ts";

const atDestination = (result: ConfigLintResult, root: string, destination: string): ConfigLintResult => {
  // split/join, not replaceAll: a `$` in the destination stays literal.
  const text = (value: string) => value.split(root).join(destination);
  const source = (value: ValidationIssueSource): ValidationIssueSource =>
    "file" in value && value.file !== undefined ? { ...value, file: text(value.file) } : value;
  return {
    ...result,
    file: text(result.file),
    landofile: text(result.landofile),
    violations: result.violations.map((violation) => ({
      ...violation,
      message: text(violation.message),
      ...(violation.suggestion === undefined ? {} : { suggestion: text(violation.suggestion) }),
      ...(violation.source === undefined ? {} : { source: source(violation.source) }),
      ...(violation.related === undefined
        ? {}
        : {
            related: violation.related.map((related) =>
              related.source === undefined ? related : { ...related, source: source(related.source) },
            ),
          }),
    })),
    ...(result.skipped === undefined
      ? {}
      : {
          skipped: result.skipped.map((skip) => ({
            ...skip,
            message: text(skip.message),
            ...(skip.source === undefined
              ? {}
              : { source: { ...skip.source, file: text(skip.source.file) } }),
          })),
        }),
  };
};

const valueAt = (
  value: unknown,
  path: ValidationIssuePath,
): { readonly found: boolean; readonly value?: unknown } => {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, key))
      return { found: false };
    current = Reflect.get(current, key);
  }
  return { found: true, value: current };
};

/**
 * Whether a layer may set `path`, a value below it, or an ancestor value that holds it. A list
 * index is not a coordinate across layers: keyed merging relocates entries, so any list the
 * layer authors on the way counts.
 */
const setsValueAt = (layer: ValueOrigins<ValidationIssuePath>, path: ValidationIssuePath): boolean => {
  let node = layer;
  for (const key of path) {
    if (typeof key === "number") return node.children.size > 0;
    const child = node.children.get(key);
    if (child === undefined) return node !== layer && node.children.size === 0;
    node = child;
  }
  return true;
};

/**
 * Move a generated-Landofile finding to the recipe that declares the value, when the value the
 * recipe layers select is the value the generated Landofile holds there. Anything else keeps the
 * generated Landofile location.
 */
const recipeAttribution = (
  resolution: ResolvedRecipeSource,
  selected: ReturnType<typeof selectedRecipeConfig>,
  generated: unknown,
) => {
  return (violation: ConfigLintViolation, generatedFile: string): ConfigLintViolation => {
    const source = violation.source;
    if (
      selected === undefined ||
      source === undefined ||
      !("file" in source) ||
      source.file !== generatedFile
    )
      return violation;
    if (selected.undecided.some((layer) => setsValueAt(layer, source.path))) return violation;
    let origin = selected.origins;
    let depth = 0;
    for (const key of source.path) {
      const child = origin.children.get(key);
      if (child === undefined) break;
      origin = child;
      depth += 1;
    }
    const [collection, index, ...authored] = origin.source;
    const layer = typeof index === "number" ? resolution.configLayers[index] : undefined;
    if (collection !== "configLayers" || layer === undefined || origin.deleted) return violation;
    const anchor = source.path.slice(0, depth);
    const declared = valueAt(selected.value, anchor);
    const written = valueAt(generated, anchor);
    if (!declared.found || !written.found || !isDeepStrictEqual(declared.value, written.value))
      return violation;
    const path = [...layer.prefix, ...authored, ...source.path.slice(depth)];
    const { line: _line, column: _column, ...rest } = violation;
    const authoredYaml = layer.declaration.authoredYaml;
    return {
      ...rest,
      source: recipeSource(layer.declaration, path),
      ...(authoredYaml === undefined ? {} : sourceCoordinates(authoredYaml, path)),
    };
  };
};

/**
 * Mask any app-scoped graph, registry, or manifest resolution inherited from the caller.
 */
const candidatePluginView = (host: HostPluginView) => {
  const graph = Layer.succeed(
    PluginContributionGraph,
    PluginContributionGraph.of({
      plugins: host.plugins,
      globalPlugins: host.plugins,
      certificateAuthorities: host.certificateAuthorities,
      commands: [],
      hostContext: Context.empty(),
    }),
  );
  return PluginRegistryLayer.layerWith({ app: false, user: false }, bundledPluginModules()).pipe(
    Layer.provideMerge(graph),
  );
};

type HostPluginView = Pick<PluginContributionGraphShape, "plugins" | "certificateAuthorities">;

/** Use the graph's pre-app selection: an app-local plugin may shadow a host plugin of the same name. */
export const hostPlugins: Effect.Effect<HostPluginView> = Effect.map(
  Effect.serviceOption(PluginContributionGraph),
  (graph) => {
    if (Option.isSome(graph))
      return {
        plugins: graph.value.globalPlugins,
        certificateAuthorities: globalCertificateAuthorities(graph.value),
      };
    const modules = bundledPluginModules();
    const plugins = systemPluginsFromModules(modules).map((plugin, index) => {
      const entry = modules[index];
      return entry === undefined ? plugin : { ...plugin, entry };
    });
    return { plugins, certificateAuthorities: pluginCertificateAuthorities(plugins) };
  },
);

/**
 * Lint the exact files a ready preparation would write into an empty destination, as the app it
 * would initialize. The files are served from memory, so nothing in the destination is read or
 * written, no remote source is fetched, and no provider or plan cache is consulted.
 */
export const makeRecipeCandidateLinter = Effect.fnUntraced(function* (input: {
  readonly compiled: CompiledRecipe;
  readonly resolution: ResolvedRecipeSource;
}) {
  const context = yield* Layer.build(candidatePluginView(yield* hostPlugins));
  const registry = Context.get(context, PluginRegistry);
  const list = yield* Effect.cached(registry.list);
  const serviceTypes = new Map<string, ReturnType<typeof registry.loadServiceType>>();
  const loadServiceType = Effect.fnUntraced(function* (id: string) {
    let loaded = serviceTypes.get(id);
    if (loaded === undefined) {
      loaded = yield* Effect.cached(registry.loadServiceType(id));
      serviceTypes.set(id, loaded);
    }
    return yield* loaded;
  });
  const plugins = Context.add(context, PluginRegistry, { ...registry, list, loadServiceType });
  const select = selectedRecipeConfig(
    input.resolution.source,
    input.resolution.configLayers.map(({ value }) => value),
  );
  return Effect.fn("RecipeInit.lintCandidate")(function* (prepared: PreparedRecipeInit) {
    const files = new Map(
      prepared.candidateOutputs.map(({ destination, content }) => [destination, content]),
    );
    const text = new TextDecoder().decode(files.get(LANDOFILE_NAME));
    const generatedFile = join(prepared.appRoot, LANDOFILE_NAME);
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const root = yield* mountCandidateFiles(files);
        const linted = yield* appConfigLint({
          candidate: {
            landofile: { appRoot: root, targetFile: join(root, LANDOFILE_NAME), content: text },
            destination: prepared.appRoot,
            dataName: prepared.appName,
          },
        }).pipe(Effect.provide(plugins));
        return atDestination(linted, root, prepared.appRoot);
      }),
    );
    if (result.violations.length === 0) return result;
    const attribute = recipeAttribution(
      input.resolution,
      select({ ...input.compiled.snapshot.defaults, ...prepared.answers }),
      yamlDocumentValue(readYamlDocument(text, LANDOFILE_YAML_POLICY)),
    );
    return {
      ...result,
      violations: result.violations.map((violation) => attribute(violation, generatedFile)),
    };
  });
});
