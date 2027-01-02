import type { HostApprovalRequiredError, LandoRuntimeBootstrapError } from "@lando/sdk/errors";
import type {
  CertificateAuthorityContribution as CertificateAuthorityFactory,
  ExecutableCommandLoader,
  LandoPluginModule,
} from "@lando/sdk/plugins";
import type { CertificateAuthorityContribution, ResolvedPluginInput } from "@lando/sdk/schema";
import type { CertificateAuthority, PathsService } from "@lando/sdk/services";
import { Context, Effect, Layer, Option, type Scope } from "effect";
import { bundledPluginModules } from "../composition.ts";
import type { PluginImplementation } from "./implementation-identity.ts";
import { type ManifestDiagnostic, selectPluginManifests } from "./manifest-selection.ts";
import type { DiscoveredPlugin } from "./plugin-discovery.ts";
import type { PluginPackageRoot } from "./plugin-package-root.ts";
import type { ProjectPluginMode, ProjectPluginSelection } from "./project-plugins.ts";

export type PluginContributionSource = "bundled" | "system" | "user" | "app" | "explicit";

export interface LoadedPluginContribution extends DiscoveredPlugin {
  readonly source: PluginContributionSource;
  readonly entry?: LandoPluginModule;
  readonly packageRoot?: PluginPackageRoot;
  readonly implementation?: PluginImplementation;
  readonly implementationStable?: boolean;
}

export type CertificateAuthorityAcquisition =
  | { readonly kind: "service"; readonly service: Context.Service.Shape<typeof CertificateAuthority> }
  | { readonly kind: "contribution"; readonly contribution: CertificateAuthorityFactory }
  | { readonly kind: "module"; readonly module: string };

export interface GraphCertificateAuthorityCandidate {
  readonly id: string;
  readonly pluginName: string;
  readonly source: string;
  readonly defaultFor?: CertificateAuthorityContribution["defaultFor"];
  readonly acquisition: CertificateAuthorityAcquisition;
}

export interface GraphCommandCandidate {
  readonly id: string;
  readonly pluginName: string;
  readonly source: PluginContributionSource;
  readonly load: ExecutableCommandLoader;
  readonly descriptor: import("@lando/sdk/schema").CommandContribution;
  /** After `load`: the installed files its code came from, or undefined when none or they changed while loading. */
  readonly loadedImplementation?: () => Promise<PluginImplementation | undefined>;
}

export interface PluginContributionGraphShape {
  readonly diagnostics?: readonly ManifestDiagnostic[];
  readonly diagnosticsTruncated?: boolean;
  readonly matchedDisables?: ReadonlySet<string>;
  readonly plugins: ReadonlyArray<LoadedPluginContribution>;
  readonly globalPlugins: ReadonlyArray<LoadedPluginContribution>;
  readonly certificateAuthorities: ReadonlyArray<GraphCertificateAuthorityCandidate>;
  readonly commands: ReadonlyArray<GraphCommandCandidate>;
  readonly hostContext: Context.Context<never>;
  /** Present only for runtime graphs with app-local discovery enabled. Never imports candidate plugins. */
  readonly matchesAppPluginSelection?: (appRoot: string) => Effect.Effect<boolean>;
  /** Why this runtime can't use the own plugins of the app at `appRoot`. Present like the one above. */
  readonly appPluginRefusal?: (appRoot: string) => Effect.Effect<HostApprovalRequiredError | undefined>;
  /** What the app's own plugins in this graph were selected from. */
  readonly projectPluginCoordinates?: ProjectPluginSelection["coordinates"] | undefined;
}

/**
 * Implementation coordinates of the plugins this graph imported, for keying persisted plans, and
 * whether a plan built from them may be cached: a plugin that failed to load or whose code changed
 * while it loaded makes the loaded implementation unknowable.
 */
export const loadedPluginImplementations = (graph: PluginContributionGraphShape | undefined) => {
  const plugins = graph === undefined ? [] : [...graph.plugins, ...graph.globalPlugins];
  return {
    coordinates: plugins.flatMap(({ manifest, source, implementation }) =>
      implementation === undefined
        ? []
        : [
            {
              name: String(manifest.name),
              source,
              realpath: implementation.realpath,
              identity: implementation.identity,
            },
          ],
    ),
    cacheable: plugins.every(
      (plugin) => plugin.loadFailure === undefined && plugin.implementationStable !== false,
    ),
  };
};

export class PluginContributionGraph extends Context.Service<
  PluginContributionGraph,
  PluginContributionGraphShape
>()("@lando/engine/PluginContributionGraph") {
  static readonly layer = <R>(
    policy: PluginContributionGraphPolicy<R>,
    modules: ReadonlyArray<LandoPluginModule> = bundledPluginModules(),
  ): Layer.Layer<
    PluginContributionGraph,
    HostApprovalRequiredError | LandoRuntimeBootstrapError,
    PathsService | Exclude<R, Scope.Scope>
  > => {
    // Keep the synchronous factory available without loading installed plugins just to read the graph.
    const {
      buildContributionLayer,
    }: typeof import("./contribution-builder.ts") = require("./contribution-builder.ts");
    return buildContributionLayer(this, policy, modules, pluginCertificateAuthorities);
  };
}

/** Command ids the installed plugins register, or undefined where no plugins are loaded. */
export const installedPluginCommands = Effect.map(
  Effect.serviceOption(PluginContributionGraph),
  Option.match({
    onNone: (): ReadonlySet<string> | undefined => undefined,
    onSome: ({ commands }) => new Set(commands.map(({ id }) => id)),
  }),
);

export interface PluginContributionGraphPolicy<R = unknown> {
  readonly layers: ReadonlyArray<Layer.Layer<never, unknown, R>>;
  readonly manifests: ReadonlyArray<ResolvedPluginInput>;
  readonly discovery: {
    readonly bundled: boolean;
    readonly system: boolean;
    readonly user: boolean;
    readonly app: boolean;
    readonly disable: ReadonlyArray<string>;
  };
  readonly externalImports: boolean;
  readonly cwd: string;
  /** Left out, nobody is asked, and a plugin of the project that waits for an approval is refused. */
  readonly projectPlugins?: ProjectPluginMode | undefined;
}

export const mergeLoadedPluginSources = (
  sources: ReadonlyArray<ReadonlyArray<LoadedPluginContribution>>,
  disable: ReadonlyArray<string>,
): ReadonlyArray<LoadedPluginContribution> => {
  return selectPluginManifests(sources, disable).plugins;
};

/**
 * The authorities every app on the host shares: the host-injected ones, then those the global
 * selection's plugins contribute, never the winners an app's own plugins displace.
 */
export const globalCertificateAuthorities = (
  graph: Pick<PluginContributionGraphShape, "certificateAuthorities" | "globalPlugins">,
): ReadonlyArray<GraphCertificateAuthorityCandidate> => [
  ...graph.certificateAuthorities.filter(({ acquisition }) => acquisition.kind === "service"),
  ...pluginCertificateAuthorities(graph.globalPlugins),
];

export const pluginCertificateAuthorities = (
  plugins: ReadonlyArray<LoadedPluginContribution>,
): ReadonlyArray<GraphCertificateAuthorityCandidate> =>
  plugins.flatMap((plugin) =>
    (plugin.manifest.contributes?.certificateAuthorities ?? []).map((contribution) => {
      const factory = plugin.entry?.certificateAuthorities?.get(contribution.id);
      const acquisition: CertificateAuthorityAcquisition =
        factory === undefined
          ? { kind: "module", module: contribution.module }
          : { kind: "contribution", contribution: factory };
      return {
        id: contribution.id,
        pluginName: plugin.manifest.name,
        source: plugin.source,
        ...(contribution.defaultFor === undefined ? {} : { defaultFor: contribution.defaultFor }),
        acquisition,
      };
    }),
  );

export const withPluginLayerOverrides = <A, E, R>(
  runtimeLayer: Layer.Layer<A | PluginContributionGraph, E, R>,
): Layer.Layer<A | PluginContributionGraph, E, R> => {
  const hostOverrides = Layer.effectContext(
    Effect.map(PluginContributionGraph, (graph) => graph.hostContext),
  ).pipe(Layer.provide(runtimeLayer));
  return Layer.merge(runtimeLayer, hostOverrides);
};
