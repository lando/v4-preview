import { withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import { canonicalJson } from "@lando/sdk/digest";
import { GlobalAppError } from "@lando/sdk/errors";

import { AbsolutePath } from "@lando/sdk/schema";
import { AppPlanner, GlobalAppService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { commitGlobalPolicy, prepareGlobalPolicy } from "../global-app/enablement.ts";
import { withGlobalMutation } from "../global-app/mutation.ts";
import { selectGlobalCreateProvider } from "../global-app/placement.ts";
import { prepareGlobalConfiguration } from "../global-app/preparation.ts";
import { recordGlobalGeneration } from "../global-app/reconciliation.ts";
import { assertGlobalResolution, withGlobalPrimaryExclusions } from "../global-app/resolution.ts";
import { hostProviderId } from "../providers/host-provider.ts";

export interface GlobalInstallOptions {
  readonly services?: ReadonlyArray<string>;
}

const GlobalAppPathsResultSchema = Schema.Struct({
  root: AbsolutePath,
  distLandofile: AbsolutePath,
  userLandofile: AbsolutePath,
});

export const GlobalDistResultSchema = Schema.Struct({
  path: AbsolutePath,
  status: Schema.Literals(["created", "updated", "unchanged"]),
  serviceIds: Schema.Array(Schema.String),
});

export const GlobalInstallResultSchema = Schema.Struct({
  paths: GlobalAppPathsResultSchema,
  dist: GlobalDistResultSchema,
  userLandofileCreated: Schema.Boolean,
});
export type GlobalInstallResult = typeof GlobalInstallResultSchema.Type;

/** Reconcile defaults and generated configuration without changing explicit user policy. */
const installPreparedConfiguration = Effect.fn("AppOperation.installPreparedConfiguration")(
  function* (_options: GlobalInstallOptions = {}) {
    const globalApp = yield* GlobalAppService;
    const { providerId, provider } = yield* selectGlobalCreateProvider();
    const preparation = yield* prepareGlobalConfiguration({
      providerId,
      providerCapabilities: provider.capabilities,
    });
    const current = yield* preparation.resolve();
    const prepared = yield* prepareGlobalPolicy(current.policy, current.contributions);
    const resolved = yield* preparation.resolve(prepared.policy);
    yield* assertGlobalResolution(resolved, _options.services?.length ? _options.services : undefined, {
      directOnly: true,
    });
    const candidate = yield* preparation.compile(resolved, _options.services);
    yield* candidate.verify;
    const policy = yield* commitGlobalPolicy(current.policy.revision, prepared.policy);
    yield* candidate.verify;
    const dist = yield* globalApp.regenerateDist({
      services: resolved.composableServices,
      content: candidate.content,
    });
    const user = yield* globalApp.ensureUserLandofile;
    yield* candidate.publishIncludes;
    if (candidate.resolution.errors.length === 0) yield* recordGlobalGeneration(policy.revision);
    return {
      candidate,
      result: {
        paths: yield* globalApp.paths,
        dist,
        userLandofileCreated: user.created,
      } satisfies GlobalInstallResult,
    };
  },
  (effect, _options: GlobalInstallOptions = {}) => withGlobalMutation(effect),
);

export const globalInstall = Effect.fn("AppOperation.reconcileGlobalConfiguration")(
  (options: GlobalInstallOptions = {}) =>
    installPreparedConfiguration(options).pipe(Effect.map(({ result }) => result)),
);

export const installAndLoadGlobalPlan = Effect.fn("GlobalApp.installAndLoadPlan")(
  function* (options: GlobalInstallOptions = {}) {
    const { candidate } = yield* installPreparedConfiguration(options);
    const providerId = candidate.landofile.document.provider ?? (yield* hostProviderId);
    const provider = yield* (yield* RuntimeProviderRegistry).select(providerId);
    if (canonicalJson(provider.capabilities) !== canonicalJson(candidate.providerCapabilities))
      return yield* Effect.fail(
        new GlobalAppError({
          operation: "loadPlan",
          message: "Provider capabilities changed after global configuration preparation.",
          remediation: "Retry explicitly to prepare and validate the current provider configuration.",
        }),
      );
    const planner = yield* AppPlanner;
    const plan = yield* withDiscoveryCwd(
      candidate.paths.root,
      withGlobalPrimaryExclusions(
        candidate.resolution,
        planner.plan(candidate.landofile, {
          kind: "global",
          capabilities: { placed: { provider: providerId, capabilities: provider.capabilities } },
        }),
      ),
    );
    return { materialized: true as const, paths: candidate.paths, landofile: candidate.landofile, plan };
  },
  (effect, _options: GlobalInstallOptions = {}) => withGlobalMutation(effect),
);
