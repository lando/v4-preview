import { oneShotJobConsumers } from "@lando/container-runtime/podman/service-change";
import type { AppPlan, AppPlanBase, ServiceChangeFact, ServiceName, ServicePlan } from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  type EnvironmentValueResolverSession,
  type RuntimeProviderShape,
  type ServiceChangePreview,
} from "@lando/sdk/services";
import { Effect, Scope } from "effect";
import { buildPrepareJobConsumer } from "../planner/build-prepare.ts";
import { recheckProjectExposure } from "../project-approval/exposure.ts";
import { type SecretNeed, hasSecretEnvironment, resolveNeededSecrets } from "../services/needed-secrets.ts";
import { builtImages, judgeServiceChanges, projectServiceImages } from "./service-change-judgment.ts";

export const hasSecretFiles = ({ secretFiles = [] }: ServicePlan) => secretFiles.length > 0;
export const hasBuildSecrets = (service: ServicePlan) =>
  (service.buildSecrets ?? []).length > 0 && buildPrepareJobConsumer(service) === undefined;

export const usesSecrets = (service: ServicePlan): boolean =>
  hasSecretEnvironment(service) || hasSecretFiles(service) || hasBuildSecrets(service);

interface ChangeRequest {
  readonly plan: AppPlan;
  /** The operation stops the services first, so none is kept as it runs. */
  readonly afterStop: boolean;
  /** The caller has already built the images of `plan`. */
  readonly built?: boolean;
  readonly open?: Readonly<Record<string, ReadonlyArray<ServiceChangeFact>>>;
}

type Previews = Readonly<Record<string, ServiceChangePreview>>;

/** What a container needs once it is known, or not yet known, what happens to it. */
export const containerNeed = (
  service: ServicePlan,
  preview: ServiceChangePreview | undefined,
  afterStop: boolean,
): SecretNeed => {
  // Without an answer, a stopped service still needs its files whether it starts again or is replaced.
  if (preview === undefined)
    return { service, files: afterStop && buildPrepareJobConsumer(service) === undefined };
  const { change, idle } = preview;
  if (idle === true) return { service };
  switch (change.action) {
    case "create":
    case "replace":
      return { service, environment: true, files: true };
    case "start":
      return { service, files: true };
    case "keep":
      return { service };
    case "undecided":
      return { service, files: change.otherwise === "start" };
    default:
      return change satisfies never;
  }
};

/**
 * Finds the secrets an activation needs before it stops or builds anything, and reports every one that
 * is not available. It refuses only for a secret the apply is certain to ask for. The session it opens
 * then serves the applies, so no store is asked twice; host files are read again, because the
 * operation's own events can write them. A plan without secrets asks the provider nothing.
 */
export const makeSecretCheck = (input: {
  readonly provider: RuntimeProviderShape;
  /** The whole app, so a selected service still finds the image it shares. */
  readonly app: AppPlanBase;
  readonly scope: Scope.Scope;
}) => {
  const { provider, app, scope } = input;
  let session: EnvironmentValueResolverSession | undefined;
  const open = Effect.fnUntraced(function* (plan: AppPlanBase) {
    if (session !== undefined) return session;
    yield* recheckProjectExposure(plan);
    session = yield* (yield* EnvironmentValueResolver).openSession().pipe(Scope.provide(scope));
    return session;
  });

  const resolve = Effect.fnUntraced(function* (plan: AppPlanBase, needs: ReadonlyArray<SecretNeed>) {
    const needed = needs.filter(
      ({ service, environment, files, build }) =>
        (environment === true && hasSecretEnvironment(service)) ||
        (files === true && hasSecretFiles(service)) ||
        build === true,
    );
    if (needed.length > 0) yield* resolveNeededSecrets(yield* open(plan), plan, needed);
  });

  const buildNeeds = (services: ReadonlyArray<ServicePlan>) =>
    services.filter(hasBuildSecrets).map((service): SecretNeed => ({ service, build: true }));

  /**
   * Every service gets a new container. `images` names the image builds to check with them, and
   * `files: false` leaves out secret files, for a caller that checks again before the apply.
   */
  const all = Effect.fnUntraced(function* (
    plan: AppPlan,
    options: { readonly files?: false; readonly images: "every" | "projected" | "none" },
  ) {
    const services = Object.values(plan.services);
    const withBuildSecrets = options.images === "none" ? [] : services.filter(hasBuildSecrets);
    const builds =
      options.images === "projected"
        ? (yield* projectServiceImages({ provider, app }, plan, withBuildSecrets)).builds
        : withBuildSecrets;
    yield* resolve(plan, [
      ...services.map((service) => ({ service, environment: true, files: options.files !== false })),
      ...buildNeeds(builds),
    ]);
  });

  /**
   * What the next apply of `plan` needs, by the provider's own decision about each container. Returns
   * whether an unsettled fact kept a service's environment from being checked.
   */
  const changed = Effect.fnUntraced(function* (request: ChangeRequest) {
    const { plan, afterStop, built = false } = request;
    const services = Object.values(plan.services);
    const delivered = services.filter((service) => hasSecretEnvironment(service) || hasSecretFiles(service));
    const imageServices = services.filter(
      (service) => hasSecretEnvironment(service) || hasBuildSecrets(service),
    );
    const images = built
      ? builtImages(plan)
      : yield* projectServiceImages({ provider, app }, plan, imageServices);
    const builds = buildNeeds(images.builds);
    if (delivered.length === 0) {
      yield* resolve(plan, builds);
      return false;
    }

    // A job is judged by the services it runs for.
    const names = new Set<ServiceName>(
      delivered.flatMap((service) => [service.name, ...oneShotJobConsumers(service)]),
    );
    const previews = yield* judgeServiceChanges(provider, {
      images,
      names: [...names],
      reconcile: false,
      afterStop,
      open: request.open,
      ...(delivered.some(hasSecretFiles)
        ? {
            resolveSecretFiles: (
              (opened) => (service: ServicePlan) =>
                opened.resolveSecretFiles(plan, service).pipe(Effect.orElseSucceed(() => undefined))
            )(yield* open(plan)),
          }
        : {}),
    }).pipe(
      Effect.map((judged): Previews => judged ?? {}),
      Effect.orElseSucceed((): Previews => ({})),
    );
    yield* resolve(plan, [
      ...delivered.map((service) => containerNeed(service, previews[service.name], afterStop)),
      ...builds,
    ]);
    return delivered.some((service) => {
      const action = previews[service.name]?.change.action;
      return hasSecretEnvironment(service) && (action === undefined || action === "undecided");
    });
  });

  return { all, changed, session: () => session };
};

export type SecretCheck = ReturnType<typeof makeSecretCheck>;
