import { Duration, Effect, Option, Predicate, Result } from "effect";
import { ServiceStartError } from "../errors/provider.ts";
import {
  type AppPlan,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  ServiceName,
  type ServicePlan,
} from "../schema/index.ts";
import type { RuntimeProviderShape } from "../services/index.ts";
import { TEST_SERVICE_NAME, makeTestServicePlan, requireContract } from "./_shared.ts";
import { providerContractStep } from "./provider-contract-step.ts";
import { waitForProviderFixture } from "./provider-fixture-logs.ts";

const HEALTHY_READINESS: ServicePlan["readiness"] = {
  kind: "command",
  command: ["true"],
  executionTarget: "host",
  intervalSeconds: 0,
  timeoutSeconds: 3,
  retries: 1,
};
const probeExit = (exitCode: number) => () => Effect.succeed({ exitCode, stdout: "", stderr: "" });

const removeFixture = (provider: RuntimeProviderShape, plan: AppPlan) =>
  provider
    .bringDown({ app: plan.id, plan }, { containers: "remove", volumes: false })
    .pipe(providerContractStep("bringDown removes the dependency fixture"), Effect.ignore);

/** Until a fixture handles SIGTERM, removing it waits out the stop grace period. */
const waitForFixtures = (provider: RuntimeProviderShape, plan: AppPlan, services: readonly ServiceName[]) =>
  Effect.forEach(services, (service) => waitForProviderFixture(provider, { app: plan.id, service, plan }), {
    discard: true,
  });

/** Later applies gate on a service an earlier apply of the same activation realized. */
const checkEarlierServiceGates = Effect.fnUntraced(function* (provider: RuntimeProviderShape, plan: AppPlan) {
  const service = makeTestServicePlan(plan.provider);
  const consumer = TEST_SERVICE_NAME;
  const name = ServiceName.make("earlier");
  const scenarios = [
    { condition: "service_started", command: service.command, met: true },
    { condition: "service_completed_successfully", command: ["sh", "-c", "exit 0"], met: true },
    { condition: "service_completed_successfully", command: service.command, met: false },
  ] as const;
  for (const { condition, command, met } of scenarios) {
    const step = `${condition} on ${met ? "a satisfied" : "an unfinished"} earlier service`;
    const earlier: ServicePlan = { ...service, name, ...(command === undefined ? {} : { command }) };
    const dependent: ServicePlan = { ...service, dependsOn: [{ service: name, condition, required: true }] };
    const activation: AppPlan = { ...plan, services: { [consumer]: dependent, [name]: earlier } };
    const inspect = (service: ServiceName) =>
      provider.inspect({ app: plan.id, service, plan: activation }).pipe(Effect.option);
    yield* Effect.gen(function* () {
      yield* Effect.scoped(
        provider.apply(
          { ...activation, services: { [name]: earlier } },
          // Only a satisfied completion gate declares its job, so the other one keeps running.
          { reconcile: false, ...(met ? { completionPlan: activation } : {}) },
        ),
      );
      const before = Option.getOrUndefined(yield* inspect(name));
      const gated = Effect.scoped(
        provider.apply(
          { ...activation, services: { [consumer]: dependent } },
          { reconcile: false, completionPlan: activation, activationServices: [name, consumer] },
        ),
      );
      const settled = yield* met
        ? Effect.asSome(gated)
        : gated.pipe(Effect.timeoutOption(Duration.millis(500)));
      const after = Option.getOrUndefined(yield* inspect(name));
      const started = Option.getOrUndefined(yield* inspect(consumer))?.status === "running";
      yield* requireContract(
        Option.isSome(settled) === met &&
          started === met &&
          before !== undefined &&
          after !== undefined &&
          after.containerId === before.containerId &&
          after.lastStartedAt?.getTime() === before.lastStartedAt?.getTime() &&
          (met || after.status === "running"),
        `${step} ${met ? "releases" : "holds"} the consumer without changing that service`,
        { before, after, started },
      );
      yield* waitForFixtures(provider, activation, [
        ...(command === service.command ? [name] : []),
        ...(met ? [consumer] : []),
      ]);
    }).pipe(Effect.ensuring(removeFixture(provider, activation)), providerContractStep(step));
  }
});

/** The gate needs only the engine's probe, so it holds for providers without continuation support. */
const checkEarlierHealthyGate = Effect.fnUntraced(function* (provider: RuntimeProviderShape, plan: AppPlan) {
  const service = makeTestServicePlan(plan.provider);
  const consumer = TEST_SERVICE_NAME;
  const name = ServiceName.make("earlier");
  const earlier: ServicePlan = { ...service, name, readiness: HEALTHY_READINESS };
  const dependent: ServicePlan = {
    ...service,
    dependsOn: [{ service: name, condition: "service_healthy", required: true }],
  };
  const activation: AppPlan = { ...plan, services: { [consumer]: dependent, [name]: earlier } };
  const release = (exitCode: number) =>
    Effect.result(
      Effect.scoped(
        provider.apply(
          { ...activation, services: { [consumer]: dependent } },
          {
            reconcile: false,
            completionPlan: activation,
            activationServices: [name, consumer],
            executeReadinessAttempt: probeExit(exitCode),
          },
        ),
      ),
    );
  const consumerRuns = provider.inspect({ app: plan.id, service: consumer, plan: activation }).pipe(
    Effect.option,
    Effect.map((runtime) => Option.getOrUndefined(runtime)?.status === "running"),
  );
  yield* Effect.gen(function* () {
    yield* Effect.scoped(
      provider.apply(
        { ...activation, services: { [name]: earlier } },
        { reconcile: false, completionPlan: activation, executeReadinessAttempt: probeExit(0) },
      ),
    );
    const refused = yield* release(1);
    yield* requireContract(
      Result.isFailure(refused) && !(yield* consumerRuns),
      "an earlier unhealthy service holds its consumer",
      refused,
    );
    const released = yield* release(0);
    yield* requireContract(
      Result.isSuccess(released) && (yield* consumerRuns),
      "an earlier healthy service releases its consumer",
      released,
    );
    yield* waitForFixtures(provider, activation, [name, consumer]);
    for (const evidence of ["dependencyExit", "dependencyUnavailable"] as const) {
      const exited = evidence === "dependencyExit";
      yield* provider.bringDown(
        { app: plan.id, plan: activation },
        exited ? { containers: "stop" } : { containers: "remove", volumes: false },
      );
      const blocked = yield* release(0);
      const details =
        Result.isFailure(blocked) && blocked.failure._tag === "ServiceStartError"
          ? blocked.failure.details
          : undefined;
      const reported = Predicate.hasProperty(details, evidence) ? details[evidence] : undefined;
      yield* requireContract(
        Predicate.hasProperty(reported, "service") &&
          reported.service === name &&
          (exited || (Predicate.hasProperty(reported, "reason") && reported.reason === "missing")) &&
          !(yield* consumerRuns),
        `an earlier service that ${exited ? "exited" : "disappeared"} is reported as ${evidence}`,
        blocked,
      );
    }
  }).pipe(
    Effect.ensuring(removeFixture(provider, activation)),
    providerContractStep("service_healthy on an earlier service"),
  );
});

/** Only the later consumer requires the dependency, so this apply cannot call the failure optional. */
const checkLaterRequiredConsumer = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  plan: AppPlan,
) {
  const service = makeTestServicePlan(plan.provider);
  const later = TEST_SERVICE_NAME;
  const failing = ServiceName.make("failing");
  const optional = ServiceName.make("optional");
  const needs = (required: boolean) => [
    { service: failing, condition: "service_started" as const, required },
  ];
  const wave = {
    // RFC 2606 reserves .invalid, so no registry can serve this image.
    [failing]: {
      ...service,
      name: failing,
      artifact: { kind: "ref" as const, ref: "lando-contract.invalid/missing:1" },
    },
    [optional]: { ...service, name: optional, dependsOn: needs(false) },
  };
  const activation: AppPlan = {
    ...plan,
    services: { ...wave, [later]: { ...service, dependsOn: needs(true) } },
  };
  const applied = yield* Effect.result(
    Effect.scoped(
      provider.apply(
        { ...activation, services: wave },
        {
          reconcile: false,
          completionPlan: activation,
          activationServices: [failing, optional, later],
        },
      ),
    ),
  ).pipe(
    Effect.ensuring(removeFixture(provider, activation)),
    providerContractStep("apply a failing dependency before its required consumer"),
  );
  yield* requireContract(
    Result.isFailure(applied),
    "a required consumer in a later apply makes a failed dependency start fatal",
    applied,
  );
});

/** A provider may rerun the job. One that leaves it idle must say so, or a later consumer cannot ask for it. */
const checkIdleJobOutcome = Effect.fnUntraced(function* (provider: RuntimeProviderShape, plan: AppPlan) {
  const service = makeTestServicePlan(plan.provider);
  const consumer = TEST_SERVICE_NAME;
  const name = ServiceName.make("prepare");
  const activation: AppPlan = {
    ...plan,
    services: {
      [name]: {
        ...service,
        name,
        command: ["sh", "-c", "exit 0"],
        extensions: {
          ...service.extensions,
          [BUILD_PREPARE_JOB_EXTENSION_KEY]: { consumer, digest: "contract" },
        },
      },
      [consumer]: {
        ...service,
        dependsOn: [{ service: name, condition: "service_completed_successfully", required: true }],
      },
    },
  };
  const apply = Effect.scoped(provider.apply(activation, { reconcile: false }));
  const inspect = provider.inspect({ app: plan.id, service: name, plan: activation });
  yield* Effect.gen(function* () {
    yield* apply;
    const before = yield* inspect;
    // A rerun must get a start time that differs from the first run's.
    yield* Effect.sleep(Duration.millis(20));
    const { services } = yield* apply;
    const after = yield* inspect;
    // Without a reported start time a rerun in the same container looks idle, so skip the check.
    const idle =
      after.containerId === before.containerId &&
      after.lastStartedAt !== undefined &&
      after.lastStartedAt.getTime() === before.lastStartedAt?.getTime();
    yield* requireContract(
      !idle || (services?.[consumer] !== undefined && services[name] === undefined),
      "apply reports executed services and omits an idle generated job",
      { services, before, after },
    );
    yield* waitForFixtures(provider, activation, [consumer]);
  }).pipe(
    Effect.ensuring(removeFixture(provider, activation)),
    providerContractStep("report an idle generated job"),
  );
});

export const checkHealthyDependencyContinuation = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  plan: AppPlan,
) {
  yield* checkEarlierServiceGates(provider, plan);
  yield* checkEarlierHealthyGate(provider, plan);
  yield* checkLaterRequiredConsumer(provider, plan);
  yield* checkIdleJobOutcome(provider, plan);
  if (provider.healthyDependencyContinuation !== true) return;
  const dependency = ServiceName.make("dependency");
  const consumer = TEST_SERVICE_NAME;
  const service = makeTestServicePlan(plan.provider);
  const dependent: ServicePlan = {
    ...service,
    dependsOn: [{ service: dependency, condition: "service_healthy", required: true }],
  };
  const prerequisite: ServicePlan = {
    ...service,
    name: dependency,
    readiness: HEALTHY_READINESS,
  };
  const gated: AppPlan = { ...plan, services: { [consumer]: dependent, [dependency]: prerequisite } };
  yield* Effect.gen(function* () {
    const block = new ServiceStartError({
      providerId: provider.id,
      service: consumer,
      operation: "provider-contract-continuation",
      message: "Dependency did not complete its preparation.",
      remediation: "Prepare the dependency and retry.",
    });
    const probe = probeExit(0);
    let observedId: string | undefined;
    const blocked = yield* Effect.result(
      Effect.scoped(
        provider.apply(gated, {
          reconcile: false,
          executeReadinessAttempt: probe,
          continueHealthyDependency: (input) =>
            Effect.sync(() => {
              if (input.consumer === consumer && input.dependency === dependency)
                observedId = input.containerId;
              return block;
            }),
        }),
      ),
    ).pipe(providerContractStep("apply with blocked healthy dependency continuation"));
    yield* requireContract(
      Result.isFailure(blocked) &&
        blocked.failure._tag === "ServiceStartError" &&
        blocked.failure.operation === block.operation,
      "required healthy dependency continuation blocks apply",
      blocked,
    );
    const retained = yield* provider
      .inspect({ app: plan.id, service: dependency, plan: gated })
      .pipe(providerContractStep("blocked apply preserves the running dependency"));
    const notStarted = yield* Effect.result(
      provider.inspect({ app: plan.id, service: consumer, plan: gated }),
    ).pipe(providerContractStep("inspect consumer before continuation"));
    yield* requireContract(
      observedId !== undefined &&
        retained.containerId === observedId &&
        retained.status === "running" &&
        (Result.isSuccess(notStarted)
          ? notStarted.success.status !== "running"
          : notStarted.failure._tag === "ServiceNotFoundError"),
      "continuation names the verified running dependency and precedes consumer start",
    );
    const ready = {
      reconcile: false,
      executeReadinessAttempt: probe,
      continueHealthyDependency: () => Effect.succeed(undefined),
    };
    yield* Effect.scoped(
      provider.apply(
        { ...gated, services: { [dependency]: prerequisite } },
        {
          ...ready,
          completionPlan: gated,
        },
      ),
    ).pipe(providerContractStep("apply the dependency without its consumer"));
    const selected = { ...gated, services: { [consumer]: dependent } };
    let probed = false;
    const earlier = yield* Effect.result(
      Effect.scoped(
        provider.apply(selected, {
          ...ready,
          completionPlan: gated,
          activationServices: [dependency, consumer],
          executeReadinessAttempt: (name) => {
            probed = name === dependency;
            return probe();
          },
          continueHealthyDependency: ({ containerId }) =>
            Effect.succeed(containerId === retained.containerId ? block : undefined),
        }),
      ),
    ).pipe(providerContractStep("gate a dependency applied earlier"));
    yield* requireContract(
      probed &&
        Result.isFailure(earlier) &&
        earlier.failure._tag === "ServiceStartError" &&
        earlier.failure.operation === block.operation,
      "an earlier apply's healthy dependency still gates the consumer",
    );
    yield* Effect.scoped(provider.apply(gated, ready)).pipe(
      providerContractStep("retry releases the prepared consumer"),
    );
    yield* Effect.scoped(
      provider.apply(gated, { ...ready, continueHealthyDependency: () => Effect.succeed(block) }),
    ).pipe(providerContractStep("kept consumers do not invoke their continuation"));
    yield* waitForFixtures(provider, gated, [dependency, consumer]);
  }).pipe(Effect.ensuring(removeFixture(provider, gated)));
});
