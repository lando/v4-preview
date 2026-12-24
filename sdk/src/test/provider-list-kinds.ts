import { randomUUID } from "node:crypto";
import { Effect, Exit } from "effect";
import {
  AppId,
  type AppPlan,
  type HealthcheckPlan,
  type LandoAppKind,
  ProviderId,
  SCRATCH_PLAN_EXTENSION_KEY,
  ServiceName,
} from "../schema/index.ts";
import type { RuntimeProviderShape } from "../services/index.ts";
import { TEST_SERVICE_NAME, makeTestAppPlan, makeTestServicePlan, requireContract } from "./_shared.ts";
import { providerContractStep } from "./provider-contract-step.ts";

const UNPLANNED_SERVICE = ServiceName.make("unplanned");
const WAITING_SERVICE = ServiceName.make("waiting");
const NEVER_READY: HealthcheckPlan = {
  kind: "command",
  executionTarget: "host",
  command: ["false"],
  intervalSeconds: 0.001,
  timeoutSeconds: 1,
  retries: 1,
};

/**
 * A scratch app and a user app may share one id and root. Listing one never reports a container of
 * the other, whether an applied plan names the container or a failed start left it unrecorded.
 */
export const checkListSeparatesKinds = Effect.fnUntraced(function* (provider: RuntimeProviderShape) {
  const providerId = ProviderId.make(provider.id);
  const base = makeTestAppPlan(providerId);
  const id = AppId.make(`contract-same-id-${randomUUID().slice(0, 8)}`);
  const planFor = (kind: LandoAppKind): AppPlan => ({
    ...base,
    id,
    name: id,
    slug: id,
    extensions: kind === "scratch" ? { [SCRATCH_PLAN_EXTENSION_KEY]: { id } } : {},
  });
  const kinds = ["user", "scratch"] as const;
  const listed = (kind: LandoAppKind, includeUnplanned: boolean) =>
    provider
      .list({ app: id, kind, includeUnplanned })
      .pipe(providerContractStep(`list resolves for the ${kind} app of a shared id`));

  for (const kind of kinds) {
    const plan = planFor(kind);
    yield* Effect.scoped(provider.apply(plan, { reconcile: false })).pipe(
      providerContractStep(`apply succeeds for the ${kind} app of a shared id`),
    );
    const failed = yield* Effect.exit(
      Effect.scoped(
        provider.apply(
          {
            ...plan,
            services: {
              ...plan.services,
              [UNPLANNED_SERVICE]: {
                ...makeTestServicePlan(providerId),
                name: UNPLANNED_SERVICE,
                readiness: NEVER_READY,
              },
              [WAITING_SERVICE]: {
                ...makeTestServicePlan(providerId),
                name: WAITING_SERVICE,
                dependsOn: [{ service: UNPLANNED_SERVICE, condition: "service_healthy", required: true }],
              },
            },
          },
          {
            reconcile: false,
            executeReadinessAttempt: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
          },
        ),
      ),
    );
    yield* requireContract(
      Exit.isFailure(failed),
      `a start of the ${kind} app fails when a dependency never becomes ready`,
      failed,
    );
  }

  const seen = new Map<string, LandoAppKind>();
  for (const kind of kinds) {
    for (const includeUnplanned of [false, true]) {
      const rows = yield* listed(kind, includeUnplanned);
      const expected = includeUnplanned ? [TEST_SERVICE_NAME, UNPLANNED_SERVICE] : [TEST_SERVICE_NAME];
      yield* requireContract(
        expected.every((service) =>
          rows.some((row) => row.service === service && row.containerId !== undefined),
        ),
        `list reports the ${kind} app's own ${includeUnplanned ? "unplanned" : "planned"} containers`,
        rows,
      );
      for (const { containerId } of rows) {
        if (containerId === undefined) continue;
        yield* requireContract(
          (seen.get(containerId) ?? kind) === kind,
          "list never reports one container for both apps of a shared id",
          rows,
        );
        seen.set(containerId, kind);
      }
    }
    yield* requireContract(
      [...seen.values()].filter((owner) => owner === kind).length === 2,
      `list reports only the ${kind} app's containers`,
      [...seen],
    );
  }

  for (const kind of kinds) {
    const plan = planFor(kind);
    for (const row of yield* listed(kind, true)) {
      if (row.service === TEST_SERVICE_NAME || row.containerId === undefined) continue;
      yield* provider
        .bringDownObserved(row, "remove")
        .pipe(providerContractStep(`bringDownObserved removes the ${kind} app's unplanned container`));
    }
    yield* provider
      .bringDown({ app: id, kind, plan }, { containers: "remove", volumes: true })
      .pipe(providerContractStep(`bringDown removes the ${kind} app of a shared id`));
  }
});
