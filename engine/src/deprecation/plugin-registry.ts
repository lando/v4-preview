import {
  type ContributionRef,
  type DeprecationNotice,
  type PluginManifest,
  getSchemaDeprecation,
  publicSchemaRegistry,
} from "@lando/sdk/schema";
import { DeprecationService, PluginRegistry } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import * as AST from "effect/SchemaAST";
import {
  SETUP_BUILTIN_FLAG_NAMES,
  findSetupFlagCollision,
  manifestSetupFlagContributions,
} from "../plugins/setup-flags.ts";
import { registerBuiltInContractDeprecations } from "./built-in-contracts.ts";

type ContributionKind =
  | "serviceTypes"
  | "serviceFeatures"
  | "providers"
  | "loggers"
  | "renderers"
  | "templateEngines"
  | "fileSyncEngines"
  | "certificateAuthorities"
  | "commands";

const CONTRIBUTION_KIND_TO_DEPRECATION_KIND = {
  serviceTypes: "service-type",
  serviceFeatures: "service-feature",
  providers: "provider-extension",
  loggers: "manifest-contribution",
  renderers: "render-event",
  templateEngines: "manifest-contribution",
  fileSyncEngines: "manifest-contribution",
  certificateAuthorities: "manifest-contribution",
  commands: "command",
} as const;

const CONTRIBUTION_KINDS: ReadonlyArray<ContributionKind> = [
  "serviceTypes",
  "serviceFeatures",
  "providers",
  "loggers",
  "renderers",
  "templateEngines",
  "fileSyncEngines",
  "certificateAuthorities",
  "commands",
];

const contributionId = (entry: ContributionRef): string => (typeof entry === "string" ? entry : entry.id);

const contributionNotice = (entry: ContributionRef): DeprecationNotice | undefined =>
  typeof entry === "string" ? undefined : entry.deprecated;

const registerPluginDeprecations = Effect.fnUntraced(function* (manifests: ReadonlyArray<PluginManifest>) {
  const deprecations = yield* DeprecationService;
  for (const manifest of manifests) {
    if (manifest.deprecated !== undefined) {
      yield* deprecations.register("plugin", "plugin", manifest.name, manifest.deprecated);
    }
    for (const kind of CONTRIBUTION_KINDS) {
      const entries = manifest.contributes?.[kind] ?? [];
      for (const entry of entries) {
        const notice = contributionNotice(entry);
        if (notice !== undefined) {
          yield* deprecations.register(
            "plugin",
            CONTRIBUTION_KIND_TO_DEPRECATION_KIND[kind],
            contributionId(entry),
            notice,
          );
        }
      }
    }
    for (const service of manifest.contributes?.globalServices ?? []) {
      if (service.deprecated !== undefined) {
        yield* deprecations.register(
          "plugin",
          "manifest-contribution",
          `${manifest.name}:globalServices.${service.id}`,
          service.deprecated,
        );
      }
    }
    for (const proxy of manifest.contributes?.routerServices ?? []) {
      if (proxy.deprecated !== undefined) {
        yield* deprecations.register(
          "plugin",
          "provider-extension",
          `${manifest.name}:routerServices.${proxy.id}`,
          proxy.deprecated,
        );
      }
    }
    for (const flag of manifest.contributes?.setup?.flags ?? []) {
      if (flag.deprecated !== undefined) {
        yield* deprecations.register(
          "plugin",
          "flag",
          `${manifest.name}:setup.${flag.name}`,
          flag.deprecated,
        );
      }
    }
  }
});

type SchemaDeprecationRegistration = {
  readonly source: "schema-walk";
  readonly kind: "schema-field";
  readonly id: string;
  readonly notice: DeprecationNotice;
};

const walkAstDeprecations = (
  ast: AST.AST,
  schemaName: string,
  path: string,
  visiting: Set<AST.AST>,
  clean: WeakSet<AST.AST>,
  emitted: Set<string>,
  out: SchemaDeprecationRegistration[],
): boolean => {
  if (clean.has(ast)) return false;
  if (visiting.has(ast)) return true;
  visiting.add(ast);
  const startCount = out.length;
  let hitCycle = false;
  const notice = getSchemaDeprecation(ast);
  const id = `${schemaName}${path}`;
  if (notice !== undefined && !emitted.has(id)) {
    emitted.add(id);
    out.push({ source: "schema-walk", kind: "schema-field", id, notice });
  }
  if (ast.encoding !== undefined) {
    hitCycle =
      walkAstDeprecations(AST.toEncoded(ast), schemaName, path, visiting, clean, emitted, out) || hitCycle;
  }
  switch (ast._tag) {
    case "Objects":
      for (const property of ast.propertySignatures) {
        hitCycle =
          walkAstDeprecations(
            property.type,
            schemaName,
            `${path}.properties.${String(property.name)}`,
            visiting,
            clean,
            emitted,
            out,
          ) || hitCycle;
      }
      for (const index of ast.indexSignatures) {
        hitCycle =
          walkAstDeprecations(
            index.type,
            schemaName,
            `${path}.additionalProperties`,
            visiting,
            clean,
            emitted,
            out,
          ) || hitCycle;
      }
      break;
    case "Arrays":
      ast.elements.forEach((element, index) => {
        hitCycle =
          walkAstDeprecations(
            element,
            schemaName,
            `${path}.prefixItems[${index}]`,
            visiting,
            clean,
            emitted,
            out,
          ) || hitCycle;
      });
      for (const rest of ast.rest) {
        hitCycle =
          walkAstDeprecations(rest, schemaName, `${path}.items`, visiting, clean, emitted, out) || hitCycle;
      }
      break;
    case "Union":
      ast.types.forEach((member, index) => {
        hitCycle =
          walkAstDeprecations(member, schemaName, `${path}.anyOf[${index}]`, visiting, clean, emitted, out) ||
          hitCycle;
      });
      break;
    case "Suspend":
      hitCycle =
        walkAstDeprecations(ast.thunk(), schemaName, path, visiting, clean, emitted, out) || hitCycle;
      break;
    default:
      break;
  }
  visiting.delete(ast);
  if (!hitCycle && out.length === startCount) clean.add(ast);
  return hitCycle;
};

let cachedPublicSchemaDeprecations: ReadonlyArray<SchemaDeprecationRegistration> | undefined;

export const collectPublicSchemaDeprecations = (
  registry: Record<string, { readonly ast: AST.AST }> = publicSchemaRegistry,
): ReadonlyArray<SchemaDeprecationRegistration> => {
  if (registry === publicSchemaRegistry && cachedPublicSchemaDeprecations !== undefined) {
    return cachedPublicSchemaDeprecations;
  }
  const clean = new WeakSet<AST.AST>();
  const entries: SchemaDeprecationRegistration[] = [];
  for (const [schemaName, schema] of Object.entries(registry)) {
    walkAstDeprecations(schema.ast, schemaName, "$", new Set(), clean, new Set(), entries);
  }
  if (registry === publicSchemaRegistry) cachedPublicSchemaDeprecations = entries;
  return entries;
};

const registerSchemaDeprecations = Effect.gen(function* () {
  const deprecations = yield* DeprecationService;
  for (const entry of collectPublicSchemaDeprecations()) {
    yield* deprecations.register(entry.source, entry.kind, entry.id, entry.notice);
  }
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const plugins = yield* PluginRegistry;
    const manifests = yield* plugins.list.pipe(Effect.catch(() => Effect.succeed([])));
    const deprecations = yield* DeprecationService;
    const collision = findSetupFlagCollision(
      SETUP_BUILTIN_FLAG_NAMES,
      manifestSetupFlagContributions(manifests),
    );
    if (collision !== undefined) yield* Effect.fail(collision);
    yield* registerSchemaDeprecations;
    yield* registerBuiltInContractDeprecations(deprecations);
    yield* registerPluginDeprecations(manifests);
  }),
);
