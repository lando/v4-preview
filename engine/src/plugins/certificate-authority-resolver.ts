import { importAuthorModule } from "@lando/landofile/author-modules";
import { mapFailures } from "@lando/sdk/command-result";
import {
  AmbiguousCertificateAuthoritiesError,
  NoCertificateAuthorityError,
  PluginLoadError,
} from "@lando/sdk/errors";
import type { CertificateAuthorityContribution } from "@lando/sdk/plugins";
import { type HostPlatform, type PluginManifest, hostPlatformFamily } from "@lando/sdk/schema";
import {
  CertificateAuthority,
  Downloader,
  ManagedFileService,
  PathsService,
  ProcessRunner,
  StateStore,
} from "@lando/sdk/services";
import { preparePluginStateRoot } from "@lando/state-store/plugin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Context, Effect, Layer, Option, Predicate, Result, Scope } from "effect";
import * as HttpClient from "effect/http/HttpClient";

import { makeLandoPluginContext } from "./context.ts";
import { type GraphCertificateAuthorityCandidate, PluginContributionGraph } from "./contribution-graph.ts";

export interface CertificateAuthorityCandidateDefinition {
  readonly id: string;
  readonly pluginName: string;
  readonly source: string;
  readonly defaultFor?: { readonly platform?: ReadonlyArray<string> | undefined } | undefined;
}

type SelectionError = NoCertificateAuthorityError | AmbiguousCertificateAuthoritiesError;

const candidateContext = (candidate: CertificateAuthorityCandidateDefinition) => ({
  id: candidate.id,
  pluginName: candidate.pluginName,
  source: candidate.source,
});

export const selectCertificateAuthorityCandidate = <
  Candidate extends CertificateAuthorityCandidateDefinition,
>(
  candidates: ReadonlyArray<Candidate>,
  platform: HostPlatform,
): Result.Result<Candidate, SelectionError> => {
  const defaults = candidates.filter(
    (candidate) => candidate.defaultFor?.platform?.includes(hostPlatformFamily(platform)) === true,
  );
  const soleDefault = defaults[0];
  if (defaults.length === 1 && soleDefault !== undefined) return Result.succeed(soleDefault);
  if (defaults.length > 1) {
    return Result.fail(
      new AmbiguousCertificateAuthoritiesError({
        message: `Multiple certificate authorities declare defaultFor platform ${platform}.`,
        candidates: defaults.map(candidateContext),
        remediation: "Disable all but one matching certificate authority plugin.",
      }),
    );
  }
  const soleCandidate = candidates[0];
  if (candidates.length === 1 && soleCandidate !== undefined) return Result.succeed(soleCandidate);
  if (candidates.length === 0) {
    return Result.fail(
      new NoCertificateAuthorityError({
        message: "No certificate authority is available.",
        candidates: [],
        remediation: "Enable or install a certificate authority plugin, or provide custom certificate paths.",
      }),
    );
  }
  return Result.fail(
    new AmbiguousCertificateAuthoritiesError({
      message: "Multiple certificate authorities are available and none is the platform default.",
      candidates: candidates.map(candidateContext),
      remediation:
        "Disable all but one certificate authority plugin or add one matching defaultFor declaration.",
    }),
  );
};

/** Manifest-declared authorities, the candidate set used only where no contribution graph exists. */
export const manifestCertificateAuthorityCandidates = (
  manifests: ReadonlyArray<PluginManifest>,
): ReadonlyArray<CertificateAuthorityCandidateDefinition> =>
  manifests.flatMap((manifest) =>
    (manifest.contributes?.certificateAuthorities ?? []).map((authority) => ({
      id: authority.id,
      pluginName: String(manifest.name),
      source: "manifest",
      ...(authority.defaultFor === undefined ? {} : { defaultFor: authority.defaultFor }),
    })),
  );

/**
 * The one selection the planner and the runtime resolver share: the contribution
 * graph's candidates (including host-injected authorities), or the fallback set
 * only where no graph was built. Selection never loads or contacts an authority.
 */
export const selectContributedCertificateAuthority = <
  Candidate extends CertificateAuthorityCandidateDefinition,
>(
  graph: { readonly certificateAuthorities: ReadonlyArray<Candidate> } | undefined,
  platform: HostPlatform,
  fallback: () => ReadonlyArray<Candidate>,
): Result.Result<Candidate, SelectionError> =>
  selectCertificateAuthorityCandidate(graph?.certificateAuthorities ?? fallback(), platform);

export interface CertificateAuthorityResolverShape {
  /**
   * The id of the authority selection chose, known without loading it. Absent
   * when selection failed; `resolve` then reports why.
   */
  readonly selectedId?: string;
  readonly resolve: Effect.Effect<
    Context.Service.Shape<typeof CertificateAuthority>,
    SelectionError | PluginLoadError
  >;
}

export class CertificateAuthorityResolver extends Context.Service<
  CertificateAuthorityResolver,
  CertificateAuthorityResolverShape
>()("@lando/engine/CertificateAuthorityResolver") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const graph = yield* PluginContributionGraph;
      const paths = yield* PathsService;
      const downloader = yield* Downloader;
      const processRunner = yield* ProcessRunner;
      const managedFileService = yield* ManagedFileService;
      const stateStore = yield* StateStore;
      const privateFileAccess = yield* PrivateFileAccessService;
      const httpClient = yield* HttpClient.HttpClient;
      const scope = yield* Scope.Scope;
      const selected = selectContributedCertificateAuthority(graph, paths.platform, () => []);
      const layerDependencies = Layer.mergeAll(
        Layer.succeed(PathsService, paths),
        Layer.succeed(Downloader, downloader),
        Layer.succeed(ProcessRunner, processRunner),
      );
      const loadAuthority = Effect.fnUntraced(function* (candidate: GraphCertificateAuthorityCandidate) {
        const { id, pluginName, acquisition } = candidate;
        if (acquisition.kind === "service") return acquisition.service;
        const loadError = (message: string, cause?: unknown) =>
          new PluginLoadError({
            message,
            pluginName,
            remediation: `Repair plugin ${pluginName} so its make(ctx) factory provides certificate authority ${id}.`,
            ...(cause === undefined ? {} : { cause }),
          });
        const factory = yield* Effect.tryPromise({
          try: () => loadFactoryExport(acquisition),
          catch: (cause) =>
            loadError(
              `Failed to import certificate authority ${id}${acquisition.kind === "module" ? ` from ${acquisition.module}` : ""}.`,
              cause,
            ),
        });
        if (!isCertificateAuthorityFactory(factory)) {
          return yield* Effect.fail(loadError(`Certificate authority ${id} does not export a make factory.`));
        }
        const pluginStateRoot = yield* preparePluginStateRoot(paths, pluginName).pipe(
          mapFailures((cause) => loadError(`Failed to prepare plugin state for ${pluginName}.`, cause)),
        );
        const layer = yield* Effect.try({
          try: () =>
            factory.make(
              makeLandoPluginContext({
                id: pluginName,
                managedFileService,
                stateStore,
                pluginStateRoot,
                privateFileAccess,
                httpClient,
              }),
            ),
          catch: (cause) => loadError(`Certificate authority factory ${id} threw an error.`, cause),
        }).pipe(
          Effect.filterOrFail(
            (value): boolean => Layer.isLayer(value),
            () => loadError(`Certificate authority factory ${id} did not return a Layer.`),
          ),
        );
        const buildError = (cause: unknown) =>
          loadError(`Failed to construct certificate authority ${id}.`, cause);
        const context = yield* Layer.buildWithScope(layer.pipe(Layer.provide(layerDependencies)), scope).pipe(
          mapFailures(buildError),
          Effect.catchCauseIf(
            (cause) => Cause.hasDies(cause) && !Cause.hasFails(cause) && !Cause.hasInterrupts(cause),
            (cause) => Effect.fail(buildError(cause)),
          ),
        );
        const authority = Context.getOption(context, CertificateAuthority);
        if (Option.isNone(authority) || authority.value.id !== id) {
          return yield* Effect.fail(loadError(`Certificate authority factory did not provide ${id}.`));
        }
        return authority.value;
      });
      const acquire: CertificateAuthorityResolverShape["resolve"] = Result.match(selected, {
        onFailure: Effect.fail,
        onSuccess: loadAuthority,
      });
      const cached = yield* Effect.cached(acquire);
      return CertificateAuthorityResolver.of({
        resolve: cached,
        ...(Result.isSuccess(selected) ? { selectedId: selected.success.id } : {}),
      });
    }),
  );
}

const isCertificateAuthorityFactory = (value: unknown): value is CertificateAuthorityContribution =>
  Predicate.isObject(value) && "make" in value && typeof value.make === "function";

const loadFactoryExport = async (
  acquisition: Exclude<GraphCertificateAuthorityCandidate["acquisition"], { readonly kind: "service" }>,
): Promise<unknown> => {
  if (acquisition.kind === "contribution") return acquisition.contribution;
  const loaded = await importAuthorModule(acquisition.module);
  if (isCertificateAuthorityFactory(loaded)) return loaded;
  return Predicate.isObject(loaded) ? (loaded.certificateAuthority ?? loaded.default) : undefined;
};
