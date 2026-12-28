import { Effect, Redacted } from "effect";
import type { AppPlan } from "../schema/index.ts";
import type { ContainerSecretsRequest, RuntimeProviderShape } from "../services/index.ts";
import { TEST_SERVICE_NAME, requireContract } from "./_shared.ts";
import { providerContractStep } from "./provider-contract-step.ts";

/** The running fixture got one value from a reference and one as a literal under a secret-named variable. */
export const checkContainerSecrets = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  plan: AppPlan,
) {
  const read = (request: ContainerSecretsRequest) =>
    provider
      .readContainerSecrets({ app: plan.id }, request)
      .pipe(providerContractStep("readContainerSecrets resolves after apply"));
  const [container, ...others] = yield* read({ services: [TEST_SERVICE_NAME] });
  if (container === undefined || others.length > 0)
    return yield* requireContract(false, "readContainerSecrets reads the requested service's container once");
  yield* requireContract(
    container.service === TEST_SERVICE_NAME && container.containerId.length > 0,
    "readContainerSecrets names the container and its service",
  );
  yield* requireContract(
    Object.values(container.environment).every(Redacted.isRedacted),
    "readContainerSecrets returns only Redacted values",
  );
  const value = (name: string) => {
    const held = container.environment[name];
    return held === undefined ? undefined : Redacted.value(held);
  };
  yield* requireContract(
    value("REQUESTED") === "contract=requested" && value("CONTRACT_API_TOKEN") === "contract-literal",
    "readContainerSecrets returns the environment the container was created with",
  );
  yield* requireContract(
    container.secretVariables.join() === "REQUESTED",
    "readContainerSecrets names exactly the variables a secret supplied",
  );
  // No plan names a labeled container's secrets to this caller, so the container itself must.
  for (const request of [{ services: [] }, { services: [], containerIds: [container.containerId] }])
    yield* requireContract(
      (yield* read(request)).map(({ containerId }) => containerId).join() === container.containerId,
      "readContainerSecrets reads a container whose labels name a secret, once, when no service is requested",
    );
  yield* requireContract(
    (yield* read({ services: ["contract-absent"], containerIds: ["0".repeat(64)] })).every(
      ({ containerId }) => containerId === container.containerId,
    ),
    "readContainerSecrets returns nothing for a container that does not exist",
  );
});
