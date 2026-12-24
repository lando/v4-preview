import { Effect } from "effect";
import type { AppPlan, ServiceContainerChange } from "../schema/index.ts";
import type { PreviewApplyOptions, RuntimeProviderShape, ServiceChange } from "../services/index.ts";
import { TEST_SERVICE_NAME, makeTestServicePlan, requireContract } from "./_shared.ts";
import { providerContractStep } from "./provider-contract-step.ts";
import { waitForProviderFixture } from "./provider-fixture-logs.ts";

/**
 * A provider that implements `previewApply` answers what the next `apply` then reports for the
 * service's container: created, kept, and started again after a stop.
 */
export const checkPreviewApply = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  fixture: AppPlan,
) {
  const { previewApply } = provider;
  if (previewApply === undefined) return;
  const plan: AppPlan = {
    ...fixture,
    stores: [],
    services: { [TEST_SERVICE_NAME]: makeTestServicePlan(fixture.provider) },
  };
  const bringDown = (containers: "stop" | "remove") =>
    provider
      .bringDown({ app: fixture.id }, containers === "stop" ? { containers } : { containers, volumes: false })
      .pipe(providerContractStep(`bringDown ${containers} around an apply preview`));
  const expectPreview = Effect.fnUntraced(function* (
    action: ServiceChange["action"],
    options: Omit<PreviewApplyOptions, "reconcile">,
    step: string,
  ) {
    const previews = yield* previewApply(plan, { reconcile: false, ...options }).pipe(
      providerContractStep(step),
    );
    yield* requireContract(previews[TEST_SERVICE_NAME]?.change.action === action, step, previews);
  });
  const expectApply = Effect.fnUntraced(function* (action: ServiceContainerChange["action"], step: string) {
    const { services } = yield* Effect.scoped(provider.apply(plan, { reconcile: false })).pipe(
      providerContractStep(step),
    );
    yield* requireContract(
      services === undefined || services[TEST_SERVICE_NAME]?.action === action,
      step,
      services,
    );
  });

  yield* bringDown("remove");
  yield* expectPreview("create", {}, "previewApply answers create before the first apply");
  yield* expectApply("created", "apply creates the container its preview said it would create");
  yield* waitForProviderFixture(provider, { app: fixture.id, service: TEST_SERVICE_NAME, plan });
  yield* expectPreview("keep", {}, "previewApply answers keep for a running container");
  yield* expectApply("kept", "apply keeps the container its preview said it would keep");
  yield* expectPreview("start", { afterStop: true }, "previewApply answers start for after a stop");
  yield* bringDown("stop");
  yield* expectApply("started", "apply starts the container its preview said it would start");
  yield* bringDown("remove");
});
