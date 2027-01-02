import { mergeAppliedPlan } from "@lando/container-runtime/plan";
import { mapFailures } from "@lando/sdk/command-result";
import { readCurrentEngine } from "@lando/sdk/engine-placement";
import {
  type AppPlan,
  type AppPlanBase,
  type ServiceName,
  type VolumeCreationFact,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  type EnvironmentValueResolverSession,
  type ProviderError,
  StateStore,
} from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { prepareCheckpointSeedImages } from "../operations/checkpoint-seed-image.ts";
import { withContracts } from "../operations/data-version-types.ts";
import { selectProcessUserChangedWarnings } from "../operations/process-user-warning.ts";
import { commandStoppedDuringApply } from "../operations/service-not-ready.ts";
import { redactorForReadiness } from "../operations/service-readiness-error.ts";
import type { OpenData } from "../operations/upgrade-restore-points.ts";
import { recheckProjectExposure } from "../project-approval/exposure.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { publishProviderAdvisories } from "../providers/provider-advisories.ts";
import { buildAppKind } from "../services/build-app-kind.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { interruptOnAbort } from "../subsystems/healthcheck/attempt.ts";
import { type ActivationCredentialWorker, makeActivationCredentialWorker } from "./activation-credentials.ts";
import { takeUnreportedCreations } from "./created-volumes.ts";
import { HostMountPoints, prepareHostMountPoints } from "./host-mount-points.ts";
import { finishInterruptedRestores } from "./interrupted-restores.ts";
import { recreatedVolumeWarnings } from "./recreated-volumes.ts";
import { type PreparedRouteUrls, lowerRouteUrls } from "./route-url-bindings.ts";
import { recordRouteUrlEvidence } from "./route-url-evidence.ts";
import { type PreparedCertificates, stampPreparedCertificates } from "./service-certificates.ts";
import { withPlanVolumeCoordination } from "./volume-coordination.ts";
import { volumeCreationRecorder } from "./volume-initialization.ts";

export const openDatabaseCredentialSession = Effect.fnUntraced(function* (plan: AppPlanBase) {
  if (!Object.values(plan.services).some((service) => service.connection !== undefined)) return undefined;
  return yield* (yield* EnvironmentValueResolver).openSession();
});

export interface ActivationApply<E, R, JournalE = never, MountE = never, DataE = never> {
  readonly provider: PreparedRuntimeProvider;
  readonly plan: AppPlan;
  readonly certificates: PreparedCertificates;
  readonly routeUrls?: PreparedRouteUrls | undefined;
  readonly reconcile: boolean;
  /** The record names every service of the app, even if this apply executes only the last wave. */
  readonly complete?: boolean;
  readonly recordedPlan?: AppPlanBase;
  /** The previous record without services already removed. The apply writes the merged record itself. */
  readonly recordBaseline?: AppPlanBase | undefined;
  readonly activationServices?: readonly ServiceName[];
  /** Shared by every apply of one activation. The caller's scope records its outcomes. */
  readonly credentials?: ActivationCredentialWorker | undefined;
  readonly completionPlan?: AppPlanBase;
  readonly signal?: AbortSignal;
  /** Services outside `plan` that this operation applies or removes itself. */
  readonly alsoHandled?: ReadonlyArray<ServiceName>;
  readonly beforeApply?: Effect.Effect<void, E, R>;
  /** Judges and moves database data, as the last step before the provider opens it. */
  readonly openData?: OpenData<DataE> | undefined;
  /** Recheck mount custody around host preparation and at dispatch. Provider binding itself is not atomic. */
  readonly verifyWorkspaceMounts?: (plan: AppPlan) => Effect.Effect<void, MountE>;
  /** Journal only the provider apply, not its surrounding preparation or completion effects. */
  readonly applyJournal?: {
    readonly recordIntent: Effect.Effect<void, JournalE>;
    readonly complete: Effect.Effect<void, JournalE>;
  };
  readonly environment?: EnvironmentValueResolverSession;
  readonly previousPlan?: AppPlanBase | undefined;
  /**
   * The unfiltered recorded plan a recreated data volume is judged against. Defaults to
   * `previousPlan`, which credentials own; a caller holding a wider record passes it here.
   */
  readonly volumeBaseline?: AppPlanBase | undefined;
  /** Full desired mount intent when completion uses an observation/recording view. */
  readonly credentialPlan?: AppPlanBase;
  readonly onVolumeCreated?: (fact: VolumeCreationFact) => Effect.Effect<void, ProviderError>;
}

export const applyActivation = Effect.fn("Activation.apply")(
  <E = never, R = never, JournalE = never, MountE = never, DataE = never>(
    request: ActivationApply<E, R, JournalE, MountE, DataE>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const stamped = yield* stampPreparedCertificates(request.plan, request.certificates);
        const plan = yield* Effect.fromResult(lowerRouteUrls(stamped, request.routeUrls));
        yield* publishProviderAdvisories(request.provider);
        const record = request.recordedPlan ?? (plan === stamped ? undefined : stamped);
        // A user-app record can include earlier waves. Keep their URL evidence when this
        // apply replaces the record, without stamping unselected services from completionPlan.
        const applied = record === undefined ? undefined : recordRouteUrlEvidence(record, request.routeUrls);
        const recordedPlan =
          request.recordBaseline === undefined
            ? applied
            : mergeAppliedPlan(request.recordBaseline, applied ?? stamped);
        const complete = request.recordBaseline === undefined ? request.complete : true;
        const session = request.environment ?? (yield* (yield* EnvironmentValueResolver).openSession());
        const stateStore = yield* StateStore;
        const credentials =
          request.credentials ??
          (yield* makeActivationCredentialWorker({
            plan,
            provider: request.provider,
            previousPlan: request.previousPlan,
            desiredPlan: request.credentialPlan ?? request.completionPlan,
            complete: request.complete === true,
            session,
          }));
        const coordinated = withPlanVolumeCoordination({
          plan,
          provider: request.provider,
          stateStore,
          cachePolicy: "apply",
          body: Effect.fn("Activation.applyUnderVolumeLocks")(function* ({ verify }) {
            yield* verify;
            yield* finishInterruptedRestores({
              provider: request.provider,
              stateStore,
              returning:
                request.complete === true || buildAppKind(plan) === "scratch"
                  ? "all"
                  : new Set([
                      ...Object.values(plan.services).map(({ name }) => name),
                      ...(request.alsoHandled ?? []),
                      ...(request.activationServices ?? []),
                    ]),
              signal: request.signal,
              plans: [
                plan,
                ...[
                  request.completionPlan,
                  request.credentialPlan,
                  request.recordedPlan,
                  request.previousPlan,
                  request.volumeBaseline,
                ].filter((candidate) => candidate !== undefined),
              ],
            });
            const recordVolumeCreation = yield* volumeCreationRecorder(request.provider, plan);
            const hostMountPoints = yield* Effect.serviceOption(HostMountPoints);
            yield* request.beforeApply ?? Effect.void;
            const seeded = yield* prepareCheckpointSeedImages(plan, request.provider, stateStore);
            const recordForApply = recordedPlan ?? (seeded.plan === plan ? undefined : stamped);
            // Provider creation would make a missing directory as the container user, which under a
            // user-namespace mapping is not the host user. Create them as the host user first; a host
            // that injects the service (tests, embedding hosts) supplies its own implementation.
            if (request.verifyWorkspaceMounts !== undefined) yield* request.verifyWorkspaceMounts(plan);
            yield* recheckProjectExposure(plan);
            if (Option.isSome(hostMountPoints)) yield* hostMountPoints.value.prepare(plan);
            else yield* prepareHostMountPoints(plan);
            if (request.verifyWorkspaceMounts !== undefined) yield* request.verifyWorkspaceMounts(plan);
            yield* recheckProjectExposure(plan);
            yield* publishCommandWarnings(selectProcessUserChangedWarnings(plan, request.previousPlan));
            const data =
              request.openData === undefined
                ? undefined
                : yield* interruptOnAbort(request.openData(plan, session), request.signal);
            const stamp = <P extends AppPlanBase>(target: P): P =>
              data === undefined ? target : withContracts(target, data.contracts);
            const redactor = yield* redactorForReadiness;
            const failedPlan = request.completionPlan ?? plan;
            const applyPlan = stamp(seeded.plan);
            if (request.verifyWorkspaceMounts !== undefined) yield* request.verifyWorkspaceMounts(applyPlan);
            const apply = request.provider
              .apply(applyPlan, {
                reconcile: request.reconcile,
                ...(complete === undefined ? {} : { complete }),
                ...(recordForApply === undefined ? {} : { recordedPlan: stamp(recordForApply) }),
                ...(request.completionPlan === undefined
                  ? {}
                  : { completionPlan: stamp(request.completionPlan) }),
                ...(request.activationServices === undefined
                  ? {}
                  : { activationServices: request.activationServices }),
                ...(request.signal === undefined ? {} : { signal: request.signal }),
                resolveServiceEnvironment: (service) => session.resolveEnvironment(service.environment),
                resolveSecretFiles: (service) => session.resolveSecretFiles(plan, service),
                ...(credentials === undefined || request.provider.healthyDependencyContinuation !== true
                  ? {}
                  : { continueHealthyDependency: credentials.continueHealthyDependency }),
                // The caller's tap runs first: a receipt that cannot be persisted must not hide a
                // volume that was created, while the typed receipt failure still fails the apply.
                onVolumeCreated: (fact) =>
                  (request.onVolumeCreated?.(fact) ?? Effect.void).pipe(
                    Effect.andThen(recordVolumeCreation(fact)),
                  ),
              })
              .pipe(
                mapFailures((error) =>
                  error._tag === "ServiceStartError"
                    ? (commandStoppedDuringApply(
                        { provider: request.provider, plan: failedPlan },
                        redactor,
                        error,
                      ) ?? error)
                    : error,
                ),
                Effect.tap((result) => Effect.uninterruptible(seeded.applied(result))),
                Effect.tap(() => data?.opened ?? Effect.void),
              );
            const journal = request.applyJournal;
            if (journal === undefined) return yield* apply;
            yield* journal.recordIntent;
            return yield* Effect.uninterruptibleMask((restore) =>
              restore(apply).pipe(Effect.tap(() => journal.complete)),
            );
          }),
        });
        const result = yield* coordinated;
        const baseline = request.volumeBaseline ?? request.previousPlan;
        if (baseline !== undefined) {
          const taken = yield* takeUnreportedCreations(planAppIdentity(plan).appRoot);
          const facts = [
            ...taken,
            ...(result.createdVolumes ?? []).filter(
              (fact) => !taken.some(({ generation }) => generation === fact.generation),
            ),
          ];
          yield* publishCommandWarnings(
            recreatedVolumeWarnings({ facts, baseline, engine: yield* readCurrentEngine(request.provider) }),
          );
        }
        const proof = yield* credentials?.finish(result, plan) ?? Effect.succeed(undefined);
        return {
          ...result,
          ...(proof === undefined || proof.credentialChanges.length === 0
            ? {}
            : { credentialChanges: proof.credentialChanges }),
          ...(proof === undefined || proof.credentialUnready.size === 0
            ? {}
            : { credentialUnready: proof.credentialUnready }),
        };
      }),
    ),
);
