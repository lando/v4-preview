import { Effect } from "effect";
import type { AppPlan } from "../schema/index.ts";
import type { RuntimeProviderShape } from "../services/index.ts";
import { makeTestServicePlan, requireContract } from "./_shared.ts";
import { providerContractStep } from "./provider-contract-step.ts";

/**
 * `findArtifact` answers for the image of the applied fixture what `pullArtifact` reports without a
 * registry, and nothing for an image the runtime does not have.
 */
export const checkFindArtifact = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  fixture: AppPlan,
) {
  const { artifact } = makeTestServicePlan(fixture.provider);
  if (artifact?.kind !== "ref") return;
  const found = yield* provider
    .findArtifact({ ref: artifact.ref })
    .pipe(providerContractStep("findArtifact succeeds for the fixture's image"));
  yield* requireContract(found?.ref === artifact.ref, "findArtifact finds the image of a container", {
    found,
  });
  if (provider.capabilities.artifactPull) {
    const local = yield* provider
      .pullArtifact({ ref: artifact.ref, policy: "never" })
      .pipe(providerContractStep("pullArtifact succeeds for an image the runtime has"));
    yield* requireContract(
      found?.digest === local.digest && found?.imageId === local.imageId,
      "findArtifact reports the image pullArtifact reports",
      { found, local },
    );
  }
  const missing = yield* provider
    .findArtifact({ ref: "localhost/lando-contract-missing:absent" })
    .pipe(providerContractStep("findArtifact succeeds for an image the runtime does not have"));
  yield* requireContract(
    missing === undefined,
    "findArtifact reports nothing for an image the runtime does not have",
    { missing },
  );
});
