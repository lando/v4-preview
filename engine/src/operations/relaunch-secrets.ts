import type { AppPlanBase, Environment, ServiceName, ServicePlan } from "@lando/sdk/schema";
import { EnvironmentValueResolver, type EnvironmentValueResolverSession } from "@lando/sdk/services";
import { Effect, Redacted, Scope } from "effect";
import { buildPrepareJobConsumer } from "../planner/build-prepare.ts";
import { recheckProjectExposure } from "../project-approval/exposure.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";

const hasReference = (service: ServicePlan) =>
  Object.values(service.environment).some((value) => typeof value !== "string" && value._tag !== "RouteText");

const hasSecretFiles = (service: ServicePlan) => (service.secretFiles ?? []).length > 0;

/** Public URLs resolve only once the router is ready, so they cannot be checked ahead of the stop. */
const resolvableEnvironment = (environment: Environment): Environment =>
  Object.fromEntries(
    Object.entries(environment).filter(
      ([, value]) => typeof value === "string" || value._tag !== "RouteText",
    ),
  );

/**
 * Resolves what a relaunch needs from secret sources while the app still runs, so a missing source
 * stops nothing. `prepare` works once per activation, and applies through the session it opened ask no
 * secret store again. They do read host files again, because the operation's own events can write them.
 * Services that need nothing open no session.
 */
export const makeRelaunchSecrets = Effect.fnUntraced(function* (input: {
  readonly plan: AppPlanBase;
  readonly provider: PreparedRuntimeProvider;
  readonly scope: Scope.Scope;
  /** Every selected service gets a new container; otherwise only those whose secret files changed. */
  readonly replacesAll: boolean;
  /** Every image is built again, so the builds' secrets are needed too. */
  readonly rebuildsImages: boolean;
}) {
  const { plan, provider, scope, replacesAll, rebuildsImages } = input;
  let session: EnvironmentValueResolverSession | undefined;
  const prepare = yield* Effect.cached(
    Effect.gen(function* () {
      const services = Object.values(plan.services);
      // A prepare job runs again only when its service gets a new container.
      const starting = replacesAll
        ? services
        : services.filter((service) => buildPrepareJobConsumer(service) === undefined);
      const withFiles = starting.filter(hasSecretFiles);
      const buildsWithSecrets = rebuildsImages
        ? services.filter((service) => (service.buildSecrets ?? []).length > 0)
        : [];
      const needsEnvironment = replacesAll && starting.some(hasReference);
      if (withFiles.length === 0 && buildsWithSecrets.length === 0 && !needsEnvironment) return;
      yield* recheckProjectExposure(plan);
      const opened = yield* (yield* EnvironmentValueResolver).openSession().pipe(Scope.provide(scope));
      session = opened;
      const files = yield* Effect.forEach(withFiles, (service) => opened.resolveSecretFiles(plan, service));
      for (const service of buildsWithSecrets) yield* opened.resolveBuildSecrets(plan, service);
      const replaced = new Set<ServiceName>(replacesAll ? starting.map(({ name }) => name) : []);
      if (!replacesAll) {
        // A container that can't be read counts as changed. The apply that follows decides.
        const held = yield* (
          provider.readSecretFiles?.(
            { app: plan.id, plan },
            Object.fromEntries(
              withFiles.map(({ name, secretFiles }) => [
                name,
                (secretFiles ?? []).map(({ target }) => target),
              ]),
            ),
          ) ?? Effect.succeed([])
        ).pipe(Effect.orElseSucceed(() => []));
        for (const [index, { name }] of withFiles.entries()) {
          const same = (files[index] ?? []).every(({ target, content }) =>
            held.some(
              (file) =>
                file.service === name &&
                file.target === target &&
                Buffer.from(Redacted.value(content)).equals(Redacted.value(file.content)),
            ),
          );
          if (!same) replaced.add(name);
        }
        for (const service of services) {
          const consumer = buildPrepareJobConsumer(service);
          if (consumer === undefined || !services.some(({ name }) => name === consumer && replaced.has(name)))
            continue;
          replaced.add(service.name);
          yield* opened.resolveSecretFiles(plan, service);
        }
      }
      for (const service of services)
        if (replaced.has(service.name))
          yield* opened.resolveEnvironment(resolvableEnvironment(service.environment));
    }),
  );
  return { prepare, session: () => session };
});

export type RelaunchSecrets = Effect.Success<ReturnType<typeof makeRelaunchSecrets>>;
